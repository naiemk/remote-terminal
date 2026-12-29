// What the other Claude sessions on this machine are doing, read from ~/.claude without any LLM:
// ~/.claude/sessions/<pid>.json (who is alive, idle or busy) and the tail of each transcript.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const HOME = path.join(os.homedir(), '.claude');
const tildify = (p) => (p || '').replace(os.homedir(), '~');

// Never block the event loop on a child process: the terminals' I/O runs on it too.
const run = (cmd, args, timeout) => new Promise((resolve) => {
  execFile(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 8 << 20, stdio: ['ignore', 'pipe', 'ignore'] }, (err, out) => resolve(err ? '' : out));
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

// What the project in `cwd` is, from its own files: git state plus the head of its README and any
// roadmap/todo file. Cheap, no LLM; handed to the model so it can see the bigger picture.
export async function projectContext(cwd) {
  const dir = (cwd || '').replace(/^~/, os.homedir());
  if (!dir || !fs.existsSync(dir)) return '';
  const git = async (...a) => (await run('git', ['-C', dir, ...a], 4000)).trim();
  const [branch, status, log] = await Promise.all([git('rev-parse', '--abbrev-ref', 'HEAD'), git('status', '--short'), git('log', '--oneline', '-8')]);
  const head = (names, n) => {
    for (const f of names) { try { return `${f}:\n${fs.readFileSync(path.join(dir, f), 'utf8').slice(0, n)}`; } catch {} }
    return '';
  };
  return [
    `branch: ${branch}`,
    `uncommitted:\n${status.split('\n').slice(0, 12).join('\n')}`,
    `recent commits:\n${log}`,
    head(['README.md', 'readme.md', 'README'], 900),
    head(['ROADMAP.md', 'TODO.md', 'docs/roadmap.md', 'PLAN.md', 'STATUS.md', 'CLAUDE.md'], 900),
  ].filter(Boolean).join('\n\n');
}

// Did the person leave this session on purpose? `/exit` (or `/quit`) leaves its command in the transcript;
// a killed terminal, a crash or a reboot leaves nothing. Ctrl+C / Ctrl+D quits leave no mark either.
export function quitByUser(sessionId) {
  const file = findTranscript(sessionId);
  if (!file) return false;
  return tailLines(file, 25, 60_000).some((l) => /<command-name>\/(exit|quit)<\/command-name>/.test(l));
}
