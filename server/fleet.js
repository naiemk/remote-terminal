// What the other Claude sessions on this machine are doing, read from ~/.claude without any LLM:
// ~/.claude/sessions/<pid>.json (who is alive, idle or busy) and the tail of each transcript.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const HOME = path.join(os.homedir(), '.claude');
const tildify = (p) => (p || '').replace(os.homedir(), '~');

// Never block the event loop on a child process: the terminals' I/O runs on it too.
const run = (cmd, args, timeout, cwd) => new Promise((resolve) => {
  execFile(cmd, args, { encoding: 'utf8', timeout, cwd, maxBuffer: 8 << 20, stdio: ['ignore', 'pipe', 'ignore'] }, (err, out) => resolve(err ? '' : out));
});

// One `ps` call gives every process's parent; works on Linux and macOS (there is no /proc on macOS).
export async function parents() {
  const map = new Map();
  for (const l of (await run('ps', ['-A', '-o', 'pid=,ppid='], 5000)).split('\n')) {
    const [pid, ppid] = l.trim().split(/\s+/).map(Number);
    if (pid) map.set(pid, ppid);
  }
  return map;
}

// Is `pid` the process `root`, or one of its descendants?
export function descendsFrom(pid, root, map) {
  for (let p = pid, i = 0; p > 1 && i < 40; p = map.get(p) || 0, i++) if (p === root) return true;
  return false;
}

function tailLines(file, n = 60, size = 200_000) {
  const fd = fs.openSync(file, 'r');
  try {
    const end = fs.fstatSync(fd).size;
    const start = Math.max(0, end - size);
    const buf = Buffer.alloc(end - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8').split('\n').slice(-n);
  } finally { fs.closeSync(fd); }
}

export function findTranscript(sessionId) {
  const dir = path.join(HOME, 'projects');
  try {
    for (const p of fs.readdirSync(dir)) {
      const f = path.join(dir, p, `${sessionId}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch {}
  return null;
}

export function activity(sessionId) {
  const file = findTranscript(sessionId);
  if (!file) return {};
  let text = '', tool = '', prompt = '';
  for (const l of tailLines(file).reverse()) {
    let d; try { d = JSON.parse(l); } catch { continue; }
    const c = d.message?.content;
    if (d.type === 'assistant' && Array.isArray(c)) {
      for (const b of c) {
        if (b.type === 'text' && !text) text = b.text;
        if (b.type === 'tool_use' && !tool) tool = b.name;
      }
    }
    if (d.type === 'user' && !prompt) {
      if (typeof c === 'string') prompt = c;
      else if (Array.isArray(c)) prompt = c.find((b) => b.type === 'text')?.text || '';
    }
    if (text && prompt) break;
  }
  return { lastText: text.slice(0, 400), lastTool: tool, lastPrompt: prompt.slice(0, 200), mtime: fs.statSync(file).mtimeMs / 1000 };
}

// The last paragraph of the agent's last reply, as you would see it at the bottom of the chat.
export function lastParagraph(sessionId, max = 600) {
  const file = findTranscript(sessionId);
  if (!file) return '';
  for (const l of tailLines(file, 200, 400_000).reverse()) {
    let d; try { d = JSON.parse(l); } catch { continue; }
    const c = d.message?.content;
    if (d.type !== 'assistant' || !Array.isArray(c)) continue;
    const t = c.filter((b) => b.type === 'text' && b.text?.trim()).pop()?.text;
    if (!t) continue;
    const para = t.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean).pop() || '';
    return para.length > max ? `${para.slice(0, max - 1)}…` : para;
  }
  return '';
}

// "[3h ago] " in front of each digest line, so a model can tell old work from what is happening now.
const when = (ts) => { const t = Date.parse(ts); if (!t) return ''; const m = Math.max(0, Math.round((Date.now() - t) / 60_000)); return `[${m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`} ago] `; };
// The text the person typed, skipping tool results and the hidden command/caveat wrappers Claude Code adds.
const userText = (c) => {
  const t = typeof c === 'string' ? c : Array.isArray(c) ? c.find((b) => b.type === 'text')?.text || '' : '';
  return /^\s*<(command-|local-command|system-reminder)|^Caveat:/.test(t) ? '' : t;
};

// A profile of a session from its transcript, no LLM: the request it started with, how many prompts and
// tool calls, what kind of work the tools were (edit/read/run/other), activity per hour over the last 12 hours,
// and when it last replied. Cached by the transcript's mtime.
const profiles = new Map();
export function profile(sessionId) {
  const file = findTranscript(sessionId);
  if (!file) return null;
  let st; try { st = fs.statSync(file); } catch { return null; }
  const hit = profiles.get(sessionId);
  if (hit && hit.mtime === st.mtimeMs) return hit.p;
  let first = '', firstAt = 0;
  try {
    const fd = fs.openSync(file, 'r'), buf = Buffer.alloc(Math.min(st.size, 256_000));
    fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
    for (const l of buf.toString('utf8').split('\n')) {
      let d; try { d = JSON.parse(l); } catch { continue; }
      firstAt ||= Date.parse(d.timestamp) || 0;
      const t = d.type === 'user' && userText(d.message?.content).trim();
      if (t) { first = t.slice(0, 400); break; }
    }
  } catch {}
  const now = Date.now(), hours = new Array(12).fill(0), tools = { edit: 0, read: 0, run: 0, other: 0 };
  let prompts = 0, calls = 0, lastReplyAt = 0, lastPromptAt = 0;
  for (const l of tailLines(file, 20_000, 3_000_000)) {
    let d; try { d = JSON.parse(l); } catch { continue; }
    const t = Date.parse(d.timestamp) || 0, c = d.message?.content, h = Math.floor((now - t) / 3_600_000);
    if (d.type === 'assistant' && Array.isArray(c)) {
      if (t && h >= 0 && h < 12) hours[11 - h]++;
      for (const b of c) {
        if (b.type === 'text' && b.text?.trim()) lastReplyAt = Math.max(lastReplyAt, t);
        if (b.type !== 'tool_use') continue;
        calls++;
        tools[/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name) ? 'edit' : /^(Read|Grep|Glob|WebFetch|WebSearch)$/.test(b.name) ? 'read' : /^(Bash|BashOutput|Monitor)$/.test(b.name) ? 'run' : 'other']++;
      }
    } else if (d.type === 'user' && userText(c).trim()) { prompts++; lastPromptAt = Math.max(lastPromptAt, t); }
  }
  const p = { first, firstAt, prompts, calls, tools, hours, lastReplyAt, lastPromptAt };
  profiles.set(sessionId, { mtime: st.mtimeMs, p });
  if (profiles.size > 100) profiles.delete(profiles.keys().next().value);
  return p;
}

// A plain-text digest of what the agent said and did since `sinceMs` (or its last `max` entries),
// small enough to hand to a model. `count` is how many entries it holds.
export function digest(sessionId, sinceMs = 0, max = 30) {
  const file = findTranscript(sessionId);
  if (!file) return { text: '', count: 0 };
  const out = [];
  for (const l of tailLines(file, 400, 600_000)) {
    let d; try { d = JSON.parse(l); } catch { continue; }
    if (sinceMs && Date.parse(d.timestamp) < sinceMs) continue;
    const c = d.message?.content, at = when(d.timestamp);
    if (d.type === 'assistant' && Array.isArray(c)) {
      for (const b of c) {
        if (b.type === 'text' && b.text.trim()) out.push(`${at}agent: ${b.text.trim().slice(0, 500)}`);
        else if (b.type === 'tool_use') out.push(`${at}tool: ${b.name} ${JSON.stringify(b.input || {}).slice(0, 120)}`);
      }
    } else if (d.type === 'user' && !sinceMs) {
      const t = userText(c);
      if (t) out.push(`${at}user: ${t.trim().slice(0, 300)}`);
    }
  }
  const last = out.slice(-max);
  return { text: last.join('\n'), count: out.length };
}

// `instances` is the server's Map of terminals; a session started in one of them gets its id
// (`terminal`) so it can be talked to and opened. Others are visible but read-only.
// Claude auto-names sessions "<folder>-<2 chars>" (plaee-6f, remote-terminal-35); those say nothing, so only a
// name that is not of that shape (one you typed with /rename) counts.
export function givenName(s) {
  const n = String(s.name || '').trim(), base = path.basename(s.cwd || '');
  return n && !new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[0-9a-z]{2}$`, 'i').test(n) ? n : '';
}

export async function snapshot(instances) {
  const sessions = [];
  const procs = await parents();
  let files = [];
  try { files = fs.readdirSync(path.join(HOME, 'sessions')).filter((f) => f.endsWith('.json')); } catch {}
  for (const f of files) {
    let s; try { s = JSON.parse(fs.readFileSync(path.join(HOME, 'sessions', f), 'utf8')); } catch { continue; }
    if (s.kind !== 'interactive' || !s.pid || !procs.has(s.pid)) continue;
    const owner = [...instances.values()].find((x) => descendsFrom(s.pid, x.pty.pid, procs));
    sessions.push({
      id: String(s.sessionId).slice(0, 8), name: (owner?.name || '').trim() || givenName(s) || path.basename(s.cwd || '') || String(s.pid),
      status: s.status || 'unknown', cwd: tildify(s.cwd), started: s.startedAt / 1000, updated: (s.updatedAt || 0) / 1000,
      terminal: owner?.id || null, sid: String(s.sessionId), socket: s.messagingSocketPath || '', ...activity(s.sessionId),
    });
  }
  // A stable order (oldest first) so cards never jump, and unique names so each card is unmistakable:
  // the terminal's own name wins, then the session's name, then its project folder; clashes get " 2", " 3"…
  sessions.sort((a, b) => (a.started || 0) - (b.started || 0) || (a.id < b.id ? -1 : 1));
  const total = new Map(), seen = new Map();
  for (const x of sessions) total.set(x.name, (total.get(x.name) || 0) + 1);
  for (const x of sessions) if (total.get(x.name) > 1) { const n = (seen.get(x.name) || 0) + 1; seen.set(x.name, n); x.name = `${x.name} ${n}`; }
  return { now: Date.now() / 1000, sessions };
}

// What changed between two snapshots, small enough to hand to a model.
export function diff(prev, cur) {
  const before = new Map((prev?.sessions || []).map((s) => [s.id, s]));
  const changes = [];
  for (const s of cur.sessions) {
    const o = before.get(s.id);
    if (!o) changes.push({ id: s.id, name: s.name, change: 'new', status: s.status, lastText: s.lastText });
    else if (o.status !== s.status || o.lastText !== s.lastText) {
      changes.push({ id: s.id, name: s.name, change: `${o.status} -> ${s.status}`, status: s.status, lastText: s.lastText });
    }
    before.delete(s.id);
  }
  for (const o of before.values()) changes.push({ id: o.id, name: o.name, change: 'ended' });
  return changes;
}

// The head of the project's README and of its roadmap/todo/CLAUDE.md, whichever exist.
function projectHeads(dir) {
  const head = (names, n) => {
    for (const f of names) { try { return `${f}:\n${fs.readFileSync(path.join(dir, f), 'utf8').slice(0, n)}`; } catch {} }
    return '';
  };
  return [head(['README.md', 'readme.md', 'README'], 900), head(['ROADMAP.md', 'TODO.md', 'docs/roadmap.md', 'PLAN.md', 'STATUS.md', 'CLAUDE.md'], 900)].filter(Boolean);
}

// What the project in `cwd` is, from its own files: git state plus the head of its README and any
// roadmap/todo file. Cheap, no LLM; handed to the model so it can see the bigger picture.
export async function projectContext(cwd) {
  const dir = (cwd || '').replace(/^~/, os.homedir());
  if (!dir || !fs.existsSync(dir)) return '';
  const git = async (...a) => (await run('git', ['-C', dir, ...a], 4000)).trim();
  const [branch, status, log] = await Promise.all([git('rev-parse', '--abbrev-ref', 'HEAD'), git('status', '--short'), git('log', '--oneline', '-8')]);
  return [
    `branch: ${branch}`,
    `uncommitted:\n${status.split('\n').slice(0, 12).join('\n')}`,
    `recent commits:\n${log}`,
    ...projectHeads(dir),
  ].filter(Boolean).join('\n\n');
}

// Read the last `size` bytes of a file without blocking the event loop; whole lines only.
async function tailAsync(file, size) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const end = (await fh.stat()).size, start = Math.max(0, end - size), buf = Buffer.alloc(end - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start) lines.shift();
    return lines;
  } finally { await fh.close(); }
}

const cut = (t, n) => { t = String(t || '').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const resultText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b?.text || '').join('\n') : '');
// What the person actually typed: not a compaction summary or a background-task notice, and without paste wrappers.
const personText = (t) => (/^\s*(This session is being continued from a previous conversation|<task-notification>|<local-command|<bash-(input|stdout|stderr)>)/.test(t) ? ''
  : t.replace(/<\/?pasted_content[^>]*>/g, '').trim());
const TODO_STATUS = { completed: 'done', in_progress: 'doing', pending: 'todo' };

// Is the agent's last reply asking the person something? A question at the end, or a question followed by a list of options.
function askedQuestion(text) {
  const paras = String(text || '').trim().split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
  if (!paras.length) return '';
  const last = paras[paras.length - 1], prev = paras[paras.length - 2] || '';
  const isList = (p) => p.split('\n').filter((l) => /^\s*(\d+[.)]|[-*•]|\(?[a-dA-D][.)])\s+/.test(l)).length >= 2;
  if (/\?\s*\**\s*$/.test(last)) return cut(isList(last) || !prev.endsWith(':') ? last : `${prev}\n${last}`, 400);
  if (isList(last) && /\?\s*\**:?\s*$/.test(prev)) return cut(`${prev}\n${last}`, 400);
  if (isList(last) && /\?/.test(last.split('\n')[0])) return cut(last, 400);
  return '';
}

// Default branch, commits ahead of it, uncommitted files, diff summary and the branch's recent commits.
async function gitFacts(dir) {
  const git = async (...a) => (await run('git', ['-C', dir, ...a], 4000)).trim();
  const branch = await git('rev-parse', '--abbrev-ref', 'HEAD');
  if (!branch) return null;
  let def = (await git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).replace(/^origin\//, '');
  if (!def) def = (await git('rev-parse', '--verify', '--quiet', 'origin/main')) ? 'main' : (await git('rev-parse', '--verify', '--quiet', 'origin/master')) ? 'master' : '';
  const [ahead, status, stat, log] = await Promise.all([
    def ? git('rev-list', '--count', `origin/${def}..HEAD`) : '',
    git('status', '--short'),
    git('diff', 'HEAD', '--shortstat'),
    git('log', '-8', '--format=%h %s (%cr)'),
  ]);
  const dirty = status.split('\n').filter(Boolean);
  return { branch, defaultBranch: def, ahead: Number(ahead) || 0, dirty: dirty.length, dirtyFiles: dirty.slice(0, 12).map((l) => l.slice(3)), diffStat: stat, log };
}

// The open PR for this branch, via gh. Cached per cwd+branch for 2 minutes; any failure is "no PR".
const prs = new Map();
async function prFacts(dir, branch, def) {
  if (!branch || branch === 'HEAD' || branch === def) return null;
  const key = `${dir}\0${branch}`, hit = prs.get(key);
  if (hit && Date.now() - hit.at < 120_000) return hit.pr;
  let pr = null;
  try {
    const j = JSON.parse(await run('gh', ['pr', 'view', '--json', 'number,title,state,url,isDraft,reviewDecision,statusCheckRollup'], 6000, dir));
    const rs = (j.statusCheckRollup || []).map((c) => String(c.conclusion || c.state || c.status || '').toUpperCase());
    const checks = !rs.length ? 'none'
      : rs.some((r) => /FAIL|ERROR|TIMED_OUT|CANCELLED|ACTION_REQUIRED|STARTUP_FAILURE/.test(r)) ? 'fail'
        : rs.some((r) => /PENDING|QUEUED|IN_PROGRESS|WAITING|REQUESTED|EXPECTED|^$/.test(r)) ? 'pending' : 'pass';
    if (j.number) pr = { number: j.number, title: cut(j.title, 120), state: j.state, url: j.url, draft: !!j.isDraft, review: j.reviewDecision || '', checks };
  } catch {}
  prs.set(key, { at: Date.now(), pr });
  if (prs.size > 50) prs.delete(prs.keys().next().value);
  return pr;
}

// Everything a model needs to explain one session to a human, no LLM: the person's own prompts (the real
// requirements), the agent's last replies (its real state), its task list, files edited and commands run,
// an unanswered question, git and the branch's PR, and the project's own docs. `since` narrows the
// transcript part to what happened after that time (for progress notes). Returns { text, facts }; facts are
// always true because they are read, not generated.
// Never throws: a malformed transcript must not leave an agent's brief or message stuck as "busy".
export async function context(s, opts) {
  try { return await gather(s, opts); } catch (e) {
    return { text: '', facts: { todos: [], pr: null, links: [], question: '', branch: '', ahead: 0, dirty: 0, edited: [], commands: [] }, error: String(e?.message || e) };
  }
}

async function gather(s, { since = 0, max = 14_000 } = {}) {
  const file = s?.sid && findTranscript(s.sid);
  const dir = (s?.cwd || '').replace(/^~/, os.homedir());
  const prompts = [], replies = [], cmds = [], edits = new Map(), tasks = new Map(), creates = new Map(), cmdById = new Map();
  let todos = null, ask = null, lastKind = '', lastText = '', first = '';
  if (file) {
    let lines = [];
    try { lines = await tailAsync(file, 3_000_000); } catch {}
    for (const l of lines) {
      let d; try { d = JSON.parse(l); } catch { continue; }
      if (d.isSidechain) continue;
      const t = Date.parse(d.timestamp) || 0, c = d.message?.content, fresh = !since || t >= since;
      if (d.type === 'assistant' && Array.isArray(c)) {
        for (const b of c) {
          if (b.type === 'text' && b.text?.trim()) {
            if (fresh) replies.push({ ts: d.timestamp, text: b.text.trim() });
            lastKind = 'text'; lastText = b.text;
          } else if (b.type === 'tool_use') {
            const inp = b.input || {};
            lastKind = 'tool';
            if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name) && fresh) {
              const f = inp.file_path || inp.notebook_path || '';
              // scratch files and Claude's own memory are not project work the person would recognise
              if (f && !/^(\/private)?\/tmp\/|\/\.claude\//.test(f)) { edits.delete(f); edits.set(f, t); }
            } else if (b.name === 'Bash' && fresh) {
              const x = { ts: d.timestamp, text: cut(inp.description || inp.command, 160), failed: false };
              cmds.push(x); cmdById.set(b.id, x);
            } else if (b.name === 'TodoWrite' && Array.isArray(inp.todos)) {
              todos = inp.todos.map((x) => ({ text: cut(x.content || x.activeForm, 140), status: TODO_STATUS[x.status] || 'todo' })).filter((x) => x.text);
            } else if (b.name === 'TaskCreate') creates.set(b.id, cut(inp.subject || inp.description, 140));
            else if (b.name === 'TaskUpdate') {
              const k = String(inp.taskId || inp.id || ''), cur = tasks.get(k);
              if (cur && inp.status === 'deleted') tasks.delete(k);
              else if (cur) { if (inp.status) cur.status = TODO_STATUS[inp.status] || cur.status; if (inp.subject) cur.text = cut(inp.subject, 140); }
            } else if (b.name === 'AskUserQuestion') ask = { id: b.id, input: inp };
          }
        }
      } else if (d.type === 'user') {
        if (Array.isArray(c)) for (const b of c) {
          if (b.type !== 'tool_result') continue;
          if (ask && b.tool_use_id === ask.id) ask = null;
          const x = cmdById.get(b.tool_use_id);
          if (x && b.is_error) x.failed = true;
          if (creates.has(b.tool_use_id)) {
            const n = resultText(b.content).match(/#(\d+)/)?.[1] || `n${tasks.size + 1}`;
            tasks.set(n, { text: creates.get(b.tool_use_id), status: 'todo' });
            creates.delete(b.tool_use_id);
          }
        }
        const txt = d.isCompactSummary ? '' : personText(userText(c));
        if (txt) {
          first ||= txt;
          if (fresh) prompts.push({ ts: d.timestamp, text: txt });
          lastKind = 'prompt'; ask = null;
        }
      }
    }
  }
  if (!todos && tasks.size) todos = [...tasks.values()].filter((x) => x.text);
  let question = '';
  if (ask) {
    const q = ask.input.questions?.[0] || ask.input;
    question = cut(`${q.question || ''}${Array.isArray(q.options) ? ` Options: ${q.options.map((o) => o?.label || o).join(' / ')}` : ''}`, 400);
  } else if (lastKind === 'text' && s?.status !== 'busy') question = askedQuestion(lastText);

  // Git for the cwd, or, when the cwd is not a repo (a folder of repos or worktrees), for the repo of the newest edited file in it.
  let g = null, gitDir = dir;
  if (dir && fs.existsSync(dir)) {
    const cands = [dir, ...[...edits.keys()].reverse().filter((f) => f.startsWith(`${dir}/`)).map((f) => path.dirname(f))];
    for (const c of [...new Set(cands)].slice(0, 4)) { if (fs.existsSync(c) && (g = await gitFacts(c))) { gitDir = c; break; } }
  }
  const pr = g ? await prFacts(gitDir, g.branch, g.defaultBranch) : null;
  const links = [...new Set(replies.slice(-6).flatMap((r) => r.text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g) || []))].slice(0, 5);
  const edited = [...edits.keys()].reverse().slice(0, 15).map(tildify);
  const facts = {
    todos: (todos || []).slice(0, 20), pr, links, question,
    branch: g?.branch || '', defaultBranch: g?.defaultBranch || '', ahead: g?.ahead || 0, dirty: g?.dirty || 0,
    edited, commands: cmds.slice(-10).reverse().map((x) => x.text + (x.failed ? ' (failed)' : '')),
  };

  const sect = (title, body) => (body && body.trim() ? `${title}\n${body.trim()}` : '');
  // The newest prompts first, up to ~5k chars, so a long session's chatter cannot push git and the replies out.
  const shownPrompts = [];
  for (let i = prompts.length - 1, n = 0; i >= 0 && shownPrompts.length < 15 && n < 5000; i--) { shownPrompts.unshift(prompts[i]); n += Math.min(prompts[i].text.length, 600); }
  const parts = [
    !since && first && !shownPrompts.some((p) => p.text === first) ? sect('HOW THE SESSION BEGAN', cut(first, 600)) : '',
    sect(since ? "THE PERSON'S PROMPTS IN THIS WINDOW (oldest first)" : "THE PERSON'S PROMPTS (oldest first; these are the real requirements)", shownPrompts.map((p) => `${when(p.ts)}${cut(p.text, 600)}`).join('\n---\n')),
    sect("THE AGENT'S LAST REPLIES (oldest first; the last one is its current state)", replies.slice(-3).map((r) => `${when(r.ts)}${cut(r.text, 1500)}`).join('\n---\n')),
    question ? sect('UNANSWERED QUESTION TO THE PERSON', question) : '',
    facts.todos.length ? sect('TASK LIST', facts.todos.map((x) => `[${x.status}] ${x.text}`).join('\n')) : '',
    sect('FILES EDITED (newest first)', edited.join('\n')),
    sect('COMMANDS RUN (newest first)', facts.commands.join('\n')),
    g ? sect('GIT', [
      gitDir !== dir && `repo ${tildify(gitDir)}`,
      `${g.branch === 'HEAD' ? 'detached HEAD' : `branch ${g.branch}`}${g.defaultBranch ? `, ${g.ahead} commit(s) ahead of origin/${g.defaultBranch}` : ''}`,
      `uncommitted: ${g.dirty} file(s)${g.dirtyFiles.length ? `: ${g.dirtyFiles.join(', ')}` : ''}`,
      g.diffStat && `diff: ${g.diffStat}`,
      g.log && `recent commits:\n${g.log}`,
    ].filter(Boolean).join('\n')) : '',
    sect('PULL REQUEST FOR THIS BRANCH', pr ? `#${pr.number} "${pr.title}" ${pr.draft ? 'draft' : pr.state}, checks ${pr.checks}${pr.review ? `, review ${pr.review}` : ''} ${pr.url}` : g && g.branch !== g.defaultBranch ? 'none found' : ''),
    links.length ? sect('PR LINKS IN ITS REPLIES', links.join('\n')) : '',
    ...(since || !dir || !fs.existsSync(dir) ? [] : projectHeads(dir).map((h) => sect('PROJECT FILE', h))),
  ].filter(Boolean);
  let text = parts.join('\n\n');
  if (text.length > max) text = `${text.slice(0, max - 1)}…`;
  return { text, facts };
}

// Did the person leave this session on purpose? `/exit` (or `/quit`) leaves its command in the transcript;
// a killed terminal, a crash or a reboot leaves nothing. Ctrl+C / Ctrl+D quits leave no mark either.
export function quitByUser(sessionId) {
  const file = findTranscript(sessionId);
  if (!file) return false;
  return tailLines(file, 25, 60_000).some((l) => /<command-name>\/(exit|quit)<\/command-name>/.test(l));
}
