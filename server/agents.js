// Per-agent chat for the manager dashboard: send an agent a message, watch it work, and end with
// one summary. Agents started in this server's terminals get the text typed into their terminal;
// any other session gets it through Claude's own peer messaging (a headless Claude with only the
// SendMessage tool, addressed to the session's socket).
import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import { snapshot, digest, context, profile } from './fleet.js';
import { askHaiku } from './haiku.js';

const TICK_MS = 3000;
const PROGRESS_MS = 40_000;   // at most one progress note per agent per this long
const PICKUP_MS = 90_000;     // idle this long after sending and never started: say so
const GIVE_UP_MS = 20 * 60_000;
const MAX_MSGS = 60;

const SUMMARY_SYSTEM = `You report on a Claude Code agent to the person who gave it a job; they read on a phone.
Plain text, no markdown, short sentences. Be concrete: name the PR number, the feature, the files or commands that matter
and whether they passed or failed, or the answer it found. If the person must do something (answer a question, approve,
merge, log in, test), say exactly what. Never invent anything: if the record does not show it, do not say it.
Give the reason, not just the action: the person has forgotten why. When you mention a PR, a merge, a deploy or a change, add
in a few words what it is for, meaning the problem it solves in the person's own terms (e.g. "PR #34 is ready to merge: it
keeps the recovery list to our own terminals without a restart"), never just "merge PR #34".`;

// Haiku words its result differently each time ("DELIVERED", "The message was delivered...", "sent"),
// so judge by meaning: a clear failure word loses, otherwise a delivery word wins.
const delivered = (t) => !/\b(FAILED|fail(ed|ure)?|unable|could not|couldn't|cannot|can't|error|denied|refused|not (been )?(sent|delivered))\b/i.test(t) && /\b(DELIVERED|sent|inbox|queued)\b/i.test(t);
// Only an explicit failure is safe to retry; a timeout or odd reply may have sent it already, and a retry would duplicate.
const failedBeforeSend = (t, code) => /\bFAILED\b/.test(t) || (code !== 0 && !t);

const BRIEF_SYSTEM = `You explain one Claude Code agent to the person who runs it. They run several agents at once and come
back hours later having forgotten what this one was for. In five seconds they must know what is going on, what it needs
from them, and what to tell it next.

You get: its status (busy = working right now; idle = finished its turn and waiting for the next instruction; waiting =
stopped at a question or permission prompt in its terminal), THE PERSON'S PROMPTS (their own words: the real goal and
requirements, oldest first), THE AGENT'S LAST REPLIES (the newest one is where things stand), an UNANSWERED QUESTION if its
last reply asked the person something, its task list, files edited, commands run, git state, the branch's pull request and
the project's docs. Lines start with their age ("[3h ago]"). Old work that was finished or dropped is history, not now.

Reply with ONE JSON object and nothing else:
{"headline": "<=90 chars: what is going on RIGHT NOW, from the person's side. E.g. "Waiting for you to choose how to fix the alert", "PR #1043 is open; checks pass, ready to merge", "Rewriting the brief prompt; tests not run yet"",
 "why": "<=140 chars: the problem this work solves, in the person's own terms, so they remember why it exists. E.g. "The recovery list showed 40 unrelated sessions; only ones opened from our terminals should be there". Not what was done; why",
 "needs": "what it needs from the person right now (an answer, a decision, approval, a login, a merge, a manual test), concrete, <=200 chars. Include a choice the agent asked for earlier that the person never answered. Exactly "" when it needs nothing; never write 'nothing' or a soft suggestion here",
 "phase": "planning" | "building" | "testing" | "review" | "shipping" | "blocked" | "done" | "idle",
 "story": "2-4 short sentences for someone who forgot everything: the goal in the person's own terms, what has been done, where it is now",
 "title": "a short name for this piece of work, 3-8 words",
 "project": "what the project is, 1 sentence",
 "about": "what the whole session is about, 1-2 sentences",
 "done": ["finished results, newest first, each 4-12 words", up to 4],
 "kind": "feature" | "app" | "research" | "bugfix" | "ops" | "other",
 "task": "the current job and why, 1-3 sentences",
 "chat": "the latest exchange: what the person asked, what the agent answered, what was left open, 1-3 sentences",
 "state": "where things stand: done, in progress, untested, what remains, 2-4 sentences",
 "blocker": "what blocks it and how to unblock it; "" if nothing does",
 "next": [{"label": "3-6 words", "prompt": "the exact instruction to send the agent, 1-2 sentences, written to the agent", "why": "one sentence citing the evidence"}]}

Rules for "next" (0 to 3 items, best first; the person can always type their own):
- If there is an UNANSWERED QUESTION, the items MUST be the answers to that question (one per option it offered, or the
  likely answers), and nothing else. The prompt is the answer, worded as the person would reply.
- Every item needs evidence and "why" names it: something the person said they want, a failing or pending check, an open
  PR waiting to merge, an unfinished task-list item, a step the agent itself said comes next, uncommitted work.
- Never suggest generic work (add tests, write docs, clean up, refactor) unless the record shows it is missing and matters.
- Fewer items beat filler. If the job is done and nothing is pending, return [] or one clear follow-up the person asked for.
- Never invent files, PRs, commands or results. Use only PR numbers, names and facts present in the input.

Writing rules: plain English, short sentences, no markdown, no file paths or code unless the person would recognise them.
Name what the person knows: PR numbers, feature names, the services and words they used in their prompts. Say times
relative ("2 h ago", "yesterday"). Always tie actions to purpose: whenever the headline, needs, story or a move names a PR,
merge, deploy or change, add a few words saying what it is for (the problem it fixes), e.g. "PR #34 ready to merge (recovery
list without restart)" rather than "PR #34 ready to merge". Do not describe the agent's tooling (reading files, running grep); describe outcomes.`;

const BRIEF_TOOLS_NOTE = `\n\nYou also have read-only tools (Read, Glob, Grep) in the project. Use them sparingly, only when the record leaves
the state or the right next step unclear (e.g. to check a roadmap or a TODO the person referred to).`;

const BUSY_REBRIEF_MS = 10 * 60_000; // a busy agent is re-briefed at most this often unless its status changed

// The facts the collector read (never the model), trimmed for the page.
const pageFacts = (f) => ({ todos: f.todos, pr: f.pr, links: f.links, question: f.question, branch: f.branch, ahead: f.ahead, dirty: f.dirty, edited: f.edited.slice(0, 8) });

const sockOk = (p) => /^\/[\w@.+\/-]+\.sock$/.test(p || '');

export function createAgents({ instances, sendTo, emit, screen = () => '' }) {
  const chats = new Map(); // session id -> { msgs, pending, summary }
  let timer = null, seq = 0;

  const chat = (id) => {
    if (!chats.has(id)) chats.set(id, { msgs: [], pending: null, summary: { text: '', for: 0, busy: false } });
    return chats.get(id);
  };
  const add = (c, who, text, extra = {}) => {
    const m = { n: ++seq, who, text: String(text).slice(0, 1500), t: Date.now(), ...extra };
    c.msgs.push(m);
    if (c.msgs.length > MAX_MSGS) c.msgs.splice(0, c.msgs.length - MAX_MSGS);
    return m;
  };
  // Sessions as of the last snapshot. Snapshots run child processes, so they are async and every
  // caller that needs fresh data goes through fresh(); find() just reads the latest.
  let known = [];
  const fresh = async () => (known = (await snapshot(instances)).sessions);
  const find = (id) => known.find((s) => s.id === id);

  // One attempt: a headless Haiku calls SendMessage once. It must answer DELIVERED or FAILED: <why>;
  // anything else (a refusal, chatter, a timeout) counts as a failure so we can retry.
  function peerOnce(socket, text) {
    return new Promise((resolve) => {
      const msg = `From the Remote Terminal manager (the person is writing from their phone): ${text}`;
      // SendMessage may be a deferred tool, so ToolSearch has to be allowed to load it.
      const p = spawn('claude', ['-p', '--model', 'haiku', '--no-session-persistence', '--allowedTools', 'SendMessage,ToolSearch'],
        { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '', done = false;
      const end = (r) => { if (done) return; done = true; clearTimeout(kill); resolve(r); };
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      const kill = setTimeout(() => { p.kill('SIGKILL'); end({ ok: false, error: 'timed out; the message may have been delivered, check the agent', retry: false }); }, 60_000);
      p.on('error', (e) => end({ ok: false, error: e.code === 'ENOENT' ? 'the claude command was not found' : e.message }));
      p.on('close', (code) => {
        const t = out.trim();
        if (code === 0 && delivered(t)) end({ ok: true });
        else end({ ok: false, error: t.slice(0, 200) || `exit ${code}`, retry: failedBeforeSend(t, code) });
      });
      p.stdin.on('error', () => {});
      p.stdin.end(`Send one message to another Claude session.
1. If the SendMessage tool is not available yet, load it with ToolSearch query "select:SendMessage".
2. Call SendMessage exactly once with to=${JSON.stringify('uds:' + socket)} and message=${JSON.stringify(msg)}.
3. If the tool result says the message was sent or delivered, reply with exactly: DELIVERED
   Otherwise reply with exactly: FAILED: <the reason in a few words>
Never call SendMessage a second time. Reply with nothing else.`);
    });
  }

  // Retried, because a model-driven send fails now and then for no lasting reason. A stale socket is
  // not retried: the session is gone. The socket is re-read each time in case the session restarted.
  async function deliverPeer(s, text) {
    let err = 'unknown error';
    for (let i = 0; i < 3; i++) {
      const cur = i ? (await fresh(), find(s.id)) : s;
      if (!cur) return { ok: false, error: 'this agent ended' };
      if (!sockOk(cur.socket)) return { ok: false, error: 'this session has no message socket' };
      if (!fs.existsSync(cur.socket)) return { ok: false, error: 'the session\'s message socket is gone; it may have exited' };
      const r = await peerOnce(cur.socket, text);
      if (r.ok) return r;
      err = r.error;
      if (!r.retry) break;
      await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
    }
    return { ok: false, error: err };
  }

  // Accepts a message at once (stage "received") and delivers it in the background, so the page can show
  // each stage: received -> forwarding -> delivered -> working (or waiting on you) -> done / failed.
  const stage = (c, m, state) => { m.state = state; (m.at ||= {})[state] = Date.now(); };
  async function send(id, text, expect = '') {
    text = String(text || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 2000);
    await fresh();
    const s = find(id);
    if (!s || !text) return { ok: false, error: s ? 'empty message' : 'no such agent' };
    const c = chat(id);
    if (c.pending) return { ok: false, error: 'wait for the agent to finish the last message' };
    // A one-tap move is only for an idle agent; if it changed since the tap, typing would answer an unseen prompt.
    if (expect && s.status !== expect) return { ok: false, error: `the agent is ${s.status} now, not ${expect}` };
    const m = add(c, 'you', text);
    // An agent in one of our terminals that is stopped at a question gets the text typed into its picker
    // (type the option's number). One outside our terminals reads no new messages until answered.
    if (s.status === 'waiting' && !s.terminal) {
      stage(c, m, 'failed');
      add(c, 'note', 'The agent is waiting at a question or approval in a terminal this server does not own, so a message cannot reach it. Answer it there.');
      emit();
      return { ok: false, error: 'the agent is waiting for an answer in its own terminal' };
    }
    stage(c, m, 'received');
    c.pending = { since: Date.now(), sawBusy: s.status === 'busy', idle: 0, lastNote: 0, lastDigest: '', noted: new Set(), busy: false, msg: m };
    emit();
    (async () => {
      stage(c, m, 'forwarding'); emit();
      let r;
      try { r = s.terminal ? sendTo(s.terminal, text) : await deliverPeer(s, text); }
      catch (e) { r = { ok: false, error: e.message }; }
      if (!r.ok) {
        stage(c, m, 'failed'); add(c, 'note', `Could not reach the agent: ${r.error}`); c.pending = null;
      } else stage(c, m, 'delivered');
      emit();
      if (c.pending) watch();
    })();
    return { ok: true, accepted: true };
  }

  async function summarize(c, id, prompt) {
    try { return (await askHaiku(SUMMARY_SYSTEM, prompt)).trim().slice(0, 700); } catch { return ''; }
  }

  // The brief at the top of an agent's page: a headline, what it needs from the person, its story, and up to
  // three grounded next moves; refreshed when the transcript has moved on.
  async function brief(s) {
    const ctx = await context(s), p = profile(s.sid) || {};
    const ago = (t) => { if (!t) return 'unknown'; const m = Math.max(0, Math.round((Date.now() / 1000 - t) / 60)); return m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
    const prompt = `Agent "${s.name}" is ${s.status} in ${s.cwd}. Started ${ago(s.started)}; last activity ${ago(s.mtime)}; ${p.prompts || 0} prompts from the person in total.\n\n${ctx.text}`;
    const idle = s.status === 'idle' && s.cwd;
    let lastErr;
    for (let i = 0; i < 2; i++) {
      try {
        const out = await (idle
          ? askHaiku(BRIEF_SYSTEM + BRIEF_TOOLS_NOTE, prompt, 'sonnet', 240_000, { cwd: s.cwd.replace(/^~/, os.homedir()), tools: ['Read', 'Glob', 'Grep'] })
          : askHaiku(BRIEF_SYSTEM, prompt, 'sonnet', 150_000));
        const j = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
        const clean = (v, n) => String(v || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, n);
        const next = (Array.isArray(j.next) ? j.next : []).map((n) => ({ label: clean(n?.label, 60), prompt: clean(n?.prompt, 600), why: clean(n?.why, 300) }))
          .filter((n) => n.label && n.prompt).slice(0, 3);
        if (!j.headline && !j.state) throw new Error('empty brief');
        const f = (v, n) => String(v || '').slice(0, n);
        const done = (Array.isArray(j.done) ? j.done : []).map((x) => f(x, 120)).filter(Boolean).slice(0, 4);
        const phase = /^(planning|building|testing|review|shipping|blocked|done|idle)$/.test(j.phase) ? j.phase : '';
        return { at: Date.now(), status: s.status, headline: clean(j.headline, 140), why: clean(j.why, 200), needs: clean(j.needs, 300), phase, story: f(j.story, 900),
          about: f(j.about, 600), done, title: f(j.title, 100), project: f(j.project, 500), kind: f(j.kind || 'other', 20), task: f(j.task, 1200), chat: f(j.chat, 1200),
          text: f(j.state, 1500), blocker: String(j.blocker || '').slice(0, 400), next, facts: pageFacts(ctx.facts) };
      } catch (e) { lastErr = e; }
    }
    return { text: '', error: lastErr?.message || 'failed' };
  }

  // Does this session need a new brief? When the transcript moved on, except that a busy agent whose status has not
  // changed is re-briefed at most every BUSY_REBRIEF_MS. `for: 0` forces one.
  const stale = (s, b) => {
    if (b.busy) return false;
    if (!b.for) return true;
    if (b.headline && b.why === undefined) return true; // written before briefs said why the work exists
    if (b.for >= (s.mtime || 0)) return false;
    return !(s.status === 'busy' && b.status === 'busy' && Date.now() - (b.at || 0) < BUSY_REBRIEF_MS);
  };

  async function refreshSummary(id) {
    if (!find(id)) await fresh();
    const s = find(id), c = chat(id);
    if (!s || !stale(s, c.summary) || c.pending) return;
    if (!s.mtime) { c.summary = { text: '', for: s.mtime || 0, busy: false }; return emit(); }
    c.summary.busy = true; emit();
    const b = await brief(s);
    // keep the old brief if this one failed; retry next time the page is opened
    c.summary = b.error ? { ...c.summary, text: c.summary.text || s.lastText || '', for: 0, busy: false, error: b.error } : { ...b, for: s.mtime || 0, busy: false };
    emit();
  }

  async function note(c, id, s) {
    const p = c.pending;
    const d = digest(s.sid, p.since);
    if (!d.count || d.text === p.lastDigest) return;
    p.lastDigest = d.text; p.lastNote = Date.now(); p.busy = true;
    const ctx = await context(s, { since: p.since, max: 6000 });
    const text = await summarize(c, id, `The person asked agent "${s.name}": "${c.msgs.findLast((m) => m.who === 'you')?.text}"\n\nWHAT HAPPENED SINCE\n${ctx.text}\n\nIn one short sentence (at most 20 words), what is it doing right now? Name the concrete thing (the file, PR, check or question), not "working on the task".`);
    p.busy = false;
    if (c.pending === p && text) { add(c, 'progress', text); emit(); }
  }

  async function finish(c, id, s, why) {
    const p = c.pending;
    if (!p || p.finishing) return;
    p.finishing = true;
    let text = why;
    if (!why) {
      const ctx = await context(s, { since: p.since, max: 8000 });
      text = (await summarize(c, id, `The person asked agent "${s.name}": "${c.msgs.findLast((m) => m.who === 'you')?.text}"\n\nWHAT HAPPENED SINCE\n${ctx.text}\n\nGive the outcome in at most 3 short sentences: what changed (the PR, files or commands that matter and whether they passed), or the answer if it was a question; then exactly what the person must do next, if anything. If the agent asked a question, end with that question.`)) || s.lastText || 'Done.';
    }
    c.msgs = c.msgs.filter((m) => m.who !== 'progress'); // the little progress notes give way to one summary
    add(c, why ? 'note' : 'summary', text);
    if (p.msg && p.msg.state !== 'failed') stage(c, p.msg, why ? 'ended' : 'done');
    c.pending = null;
    c.summary.for = 0; // the top blob is stale now
    emit();
    refreshSummary(id);
  }

  // One tick at a time (a snapshot can take longer than TICK_MS), and a message can finish while the
  // snapshot is being taken, so `pending` is read again after it.
  let ticking = false;
  async function tick() {
    if (ticking) return;
    if (![...chats.values()].some((c) => c.pending)) { clearInterval(timer); timer = null; return; }
    ticking = true;
    try { await step(await fresh()); } finally { ticking = false; }
  }
  async function step(sessions) {
    for (const [id, c] of chats) {
      const p = c.pending;
      if (!p) continue;
      const s = sessions.find((x) => x.id === id), age = Date.now() - p.since;
      if (p.msg && (p.msg.state === 'received' || p.msg.state === 'forwarding')) continue; // still being handed over
      if (!s) { finish(c, id, null, 'This agent ended.'); continue; }
      const mm = p.msg, live = mm && (mm.state === 'delivered' || mm.state === 'working' || mm.state === 'waiting');
      if (s.status === 'busy') { p.sawBusy = true; p.idle = 0; if (live && mm.state !== 'working') { stage(c, mm, 'working'); } }
      else if (s.status === 'waiting') {
        p.sawBusy = true; p.idle = 0; if (live && mm.state !== 'waiting') stage(c, mm, 'waiting');
        if (!p.noted.has('waiting')) { p.noted.add('waiting'); add(c, 'progress', 'The agent is waiting for an answer or an approval.'); emit(); }
      } else if (p.sawBusy || (s.mtime || 0) * 1000 > p.since) p.idle++;
      if (p.idle >= 2) { finish(c, id, s); continue; }
      if (s.status !== 'busy' && !p.sawBusy && age > PICKUP_MS) { finish(c, id, s, 'The message was delivered, but the agent has not acted on it yet. It may be waiting on something else.'); continue; }
      if (age > GIVE_UP_MS) { finish(c, id, s, 'Stopped waiting after 20 minutes. The agent may still be working.'); continue; }
      if (s.status === 'busy' && !p.busy && Date.now() - p.lastNote > PROGRESS_MS) note(c, id, s);
    }
    emit();
  }

  // A throw here must never become an unhandled rejection: that kills the server and every terminal in it.
  const watch = () => { timer ||= setInterval(() => tick().catch((e) => console.error(`Manager agents: ${e.stack || e.message}`)), TICK_MS); };

  // Keep every session's brief fresh in the background, two at a time, so the board is ready when opened.
  let scanning = false;
  async function scan() {
    if (scanning) return;
    scanning = true;
    try {
      const todo = (await fresh()).filter((s) => {
        const c = chat(s.id).summary;
        return stale(s, c) && !(c.error && Date.now() - (c.failedAt || 0) < 300_000);
      });
      const lane = async () => { for (let s; (s = todo.shift());) { await refreshSummary(s.id); const c = chat(s.id).summary; if (c.error) c.failedAt = Date.now(); } };
      await Promise.all([lane(), lane()]);
    } catch {} finally { scanning = false; }
  }
  const scanTimer = setInterval(scan, 45_000);
  scanTimer.unref?.();
  const firstScan = setTimeout(scan, 2000);
  firstScan.unref?.();

  return {
    send,
    open: refreshSummary,
    // Briefs for every session, one at a time (each is a model call); skips ones already current.
    async openAll(ids) { for (const id of ids) await refreshSummary(id); },
    // The first suggested move of each given agent, for "keep them going".
    nextMoves(ids) { return ids.map((id) => [id, chats.get(id)?.summary?.next?.[0]?.prompt]).filter(([, p]) => p); },
    scan,
    // This server's terminals as { pid, name }, for the recovery list (see manager-http.js).
    terminals: () => [...instances.values()].map((x) => ({ id: x.id, pid: x.pty.pid, name: x.name || '' })),
    stop() { clearInterval(scanTimer); clearTimeout(firstScan); if (timer) clearInterval(timer); },
    view() {
      const o = {};
      for (const [id, c] of chats) o[id] = { screen: (find(id)?.status === 'waiting' && find(id)?.terminal) ? screen(find(id).terminal) : '', msgs: c.msgs, pending: !!c.pending, summary: c.summary.text, summarizing: c.summary.busy, brief: { title: c.summary.title || '', task: c.summary.task || '', chat: c.summary.chat || '', project: c.summary.project || '', kind: c.summary.kind || '', blocker: c.summary.blocker || '', next: c.summary.next || [],
        about: c.summary.about || '', done: c.summary.done || [], state: c.summary.text || '', at: c.summary.at || 0, for: c.summary.for || 0,
        headline: c.summary.headline || '', why: c.summary.why || '', needs: c.summary.needs || '', phase: c.summary.phase || '', story: c.summary.story || '', facts: c.summary.facts || null } };
      for (const s of known) if (o[s.id]) o[s.id].profile = profile(s.sid);
      return o;
    },
  };
}
