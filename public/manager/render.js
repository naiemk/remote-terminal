// Renders the manager board with textContent only: agent and model text is never parsed as HTML.
// The board is rebuilt as a detached tree on every update and patched into the page (morph), so typing,
// focus and scroll survive live updates.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
let last = null, actErr = '';
let endedOpen = false, overviewOpen = false;

// ---- server actions and feedback ------------------------------------------------------------------
// act() always resolves to { ok, error?, ... }; it never throws, so callers can always tell the person what happened.
async function act(action, args, text) {
  let j = {};
  try {
    const r = await fetch('api/act', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, args, text }) });
    j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) j = { ...j, ok: false, error: j.error || `failed (${r.status})` };
    else j.ok = true;
  } catch { j = { ok: false, error: 'server unreachable' }; }
  actErr = j.ok ? '' : j.error;
  return j;
}

// Toasts: a small stack at the bottom. toast() returns a handle to update or close it.
function toast(text, o = {}) {
  const t = el('div', 'toast' + (o.kind ? ' ' + o.kind : '')), msg = el('span', 'tmsg', text);
  if (o.kind === 'busy') t.append(el('i', 'spin'));
  t.append(msg);
  let timer = null;
  const h = {
    set(text2, kind, ms = 3000) {
      t.className = 'toast' + (kind ? ' ' + kind : ''); msg.textContent = text2;
      t.querySelector('.spin')?.remove(); if (kind === 'busy') t.prepend(el('i', 'spin'));
      t.querySelector('.tbtn')?.remove();
      clearTimeout(timer); if (ms) timer = setTimeout(h.close, ms);
      return h;
    },
    close() { clearTimeout(timer); t.classList.add('out'); setTimeout(() => t.remove(), 200); },
  };
  if (o.action) { const b = el('button', 'tbtn', o.action.label); b.onclick = () => { o.action.run(); }; t.append(b); }
  $('toasts').append(t);
  if (o.ms !== 0) timer = setTimeout(h.close, o.ms || (o.kind === 'busy' ? 20000 : 3000));
  return h;
}

// Run an action with immediate feedback: the button spins at once and a toast says what happened.
async function doAct(action, args, text, o = {}) {
  const btn = o.btn, t = toast(o.busy || 'Working…', { kind: 'busy' });
  if (btn) { btn.disabled = true; btn.classList.add('loading'); }
  const j = await act(action, args, text);
  if (btn) { btn.disabled = false; btn.classList.remove('loading'); }
  if (j.ok) t.set(typeof o.done === 'function' ? o.done(j) : o.done || 'Done', 'ok');
  else t.set((o.fail || 'Failed') + ': ' + j.error, 'bad', 6000);
  return j;
}

// ---- sending to agents: one tap, a few seconds to undo, then an optimistic "Sent" line ----------
const queued = new Map(); // id -> { label, prompt, timer, toast }
const sent = new Map();   // id -> { label, prompt, at, error? } until the server's state shows the message
const UNDO_MS = 4000;
const agentName = (id) => last?.fleet?.sessions.find((s) => s.id === id)?.name || 'agent';
const rerender = () => last && render(last);
const statusOf = (id) => { const s = last?.fleet?.sessions.find((x) => x.id === id); return s ? kind(s) : ''; };

function queueSend(id, label, prompt) {
  if (queued.has(id)) cancelSend(id, true);
  const q = { label, prompt };
  q.toast = toast(`Sending “${label}” to ${agentName(id)}…`, { ms: UNDO_MS + 400, action: { label: 'Undo', run: () => cancelSend(id) } });
  q.timer = setTimeout(() => {
    queued.delete(id); q.toast.close();
    // It may have started working or stopped at a question meanwhile: typing then would answer a prompt you never saw.
    if (statusOf(id) !== 'idle' || last?.agents?.[id]?.pending) { toast(`Not sent: ${agentName(id)} is no longer idle.`, { kind: 'bad' }); rerender(); return; }
    sendNow(id, label, prompt, 'idle');
  }, UNDO_MS);
  queued.set(id, q);
  rerender();
}
function cancelSend(id, quiet) {
  const q = queued.get(id); if (!q) return;
  clearTimeout(q.timer); queued.delete(id); q.toast.close();
  if (!quiet) toast('Cancelled. Nothing was sent.');
  rerender();
}
async function sendNow(id, label, prompt, expect) {
  sent.set(id, { label, prompt, at: Date.now() });
  rerender();
  const t = toast(`Sending to ${agentName(id)}…`, { kind: 'busy' });
  const j = await act('agent_send', expect ? { id, expect } : { id }, prompt);
  if (j.ok) t.set(`Sent to ${agentName(id)}`, 'ok');
  else { t.set('Not sent: ' + j.error, 'bad', 6000); sent.set(id, { label, prompt, at: Date.now(), error: j.error }); }
  rerender();
  return j;
}
// The optimistic line goes away once the agent's chat shows the message (or after two minutes).
function sentLine(id) {
  const x = sent.get(id); if (!x) return null;
  const a = (last?.agents || {})[id] || {}, m = (a.msgs || []).findLast((y) => y.who === 'you');
  if (!x.error && ((m && m.text === x.prompt && m.t >= x.at - 5000) || Date.now() - x.at > 120000)) { sent.delete(id); return null; }
  return x;
}

// ---- small helpers ------------------------------------------------------------------------------
const ago = (t) => { const m = Math.max(0, Math.round((Date.now() / 1000 - t) / 60)); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
const RANK = { waiting: 0, busy: 1, idle: 2, other: 3 };
const kind = (s) => { const v = String(s.status).toLowerCase(); return v === 'running' ? 'busy' : RANK[v] != null ? v : 'other'; };
const brief = (id) => ((last?.agents || {})[id] || {}).brief || {};
const needsOf = (id) => { const b = brief(id); return String(b.needs || b.blocker || '').trim(); };
const group = (s) => (kind(s) === 'waiting' || needsOf(s.id) ? 'needs' : kind(s) === 'busy' ? 'working' : 'idle');
const STATUS = { waiting: 'Waiting on you', busy: 'Working', idle: 'Idle', other: '' };
const statusLabel = (s) => STATUS[kind(s)] || String(s.status || '');
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '');
const headline = (s) => { const b = brief(s.id); return b.headline || b.title || b.task || s.lastText || 'Reading the session…'; };
const PHASES = ['planning', 'building', 'testing', 'review', 'shipping', 'blocked', 'done', 'idle'];

// The main app's address comes from the menu link (?app=<origin>) and is remembered.
const app = (() => { const q = safeUrl(new URLSearchParams(location.search).get('app')); try { if (q) localStorage.setItem('app', q); return q || safeUrl(localStorage.getItem('app')); } catch { return q || ''; } })();
const consoleUrl = (id) => `${app || location.origin}/#${encodeURIComponent(id)}`;

function statusEl(s) { const w = el('span', 'st ' + kind(s)); w.append(el('i', 'sdot'), el('span', '', statusLabel(s))); return w; }
function phaseEl(p) { return PHASES.includes(p) ? el('span', 'phase ph-' + p, p) : null; }

// Fact chips: PR and its checks, branch, unpushed commits, uncommitted files, todo progress.
function factChips(id, o = {}) {
  const f = brief(id).facts || {}, w = el('div', 'facts');
  if (f.pr && f.pr.number) {
    const ck = { pass: '✓', fail: '✗', pending: '…' }[f.pr.checks] || '';
    const u = safeUrl(f.pr.url), c = el(u ? 'a' : 'span', 'fact pr ck-' + (f.pr.checks || 'none'));
    if (u) { c.href = u; c.target = '_blank'; c.rel = 'noopener'; }
    c.append(el('b', '', `PR #${f.pr.number}`)); if (f.pr.draft) c.append(el('span', '', 'draft'));
    if (ck) c.append(el('span', 'ck', ck));
    w.append(c);
  }
  if (f.branch) w.append(el('span', 'fact mono', '⎇ ' + f.branch));
  if (f.ahead) w.append(el('span', 'fact', `↑${f.ahead} unpushed`));
  if (f.dirty) w.append(el('span', 'fact warn', `${f.dirty} uncommitted`));
  const td = Array.isArray(f.todos) ? f.todos : [];
  if (td.length && !o.noTodos) {
    const n = td.filter((x) => x.status === 'done').length, c = el('span', 'fact todo');
    const bar = el('i', 'tbar'), fill = el('i'); fill.style.width = Math.round((n / td.length) * 100) + '%'; bar.append(fill);
    c.append(bar, el('b', '', `${n}/${td.length}`)); w.append(c);
  }
  return w.childElementCount ? w : null;
}

// The action part of a card: queued/sent feedback, progress of the last message, one-tap next moves and a message box.
function nextBox(id, o = {}) {
  const a = (last?.agents || {})[id] || {}, b = a.brief || {}, e = el('div', 'nextbox');
  e.dataset.id = id;
  const q = queued.get(id), x = sentLine(id);
  if (q) {
    const r = el('div', 'sentline queued'); r.append(el('i', 'spin'), el('span', '', `Sending “${q.label}”…`));
    const u = el('button', 'btn ghost sm', 'Undo'); u.onclick = () => cancelSend(id); r.append(u); e.append(r);
  } else if (x) {
    const r = el('div', 'sentline' + (x.error ? ' bad' : ''));
    r.append(el('span', '', x.error ? `Not sent: “${x.label}” (${x.error})` : `Sent: “${x.label}”`));
    if (x.error) { const rt = el('button', 'btn ghost sm', 'Retry'); rt.onclick = () => { sent.delete(id); sendNow(id, x.label, x.prompt); }; r.append(rt); }
    e.append(r);
  } else {
    const m = (a.msgs || []).findLast((y) => y.who === 'you');
    if (m && (a.pending || m.state === 'failed')) e.append(stageBar(m));
  }
  if (a.screen) e.append(el('pre', 'screen', a.screen), el('div', 'hint', 'It is asking you something. Type the option number or your answer below.'));
  const opts = (b.next || []).slice(0, 3);
  if (opts.length) {
    const mv = el('div', 'moves' + (o.why ? ' why' : ''));
    opts.forEach((n) => {
      const bt = el('button', 'move', n.label); bt.title = n.prompt; bt.disabled = !!q || !!a.pending || statusOf(id) !== 'idle';
      bt.onclick = (ev) => { ev.stopPropagation(); const cur = brief(id).next?.find((y) => y.label === n.label) || n; queueSend(id, cur.label, cur.prompt); };
      if (o.why) { const row = el('div', 'moverow'); row.append(bt); if (n.why) row.append(el('small', '', n.why)); mv.append(row); } else mv.append(bt);
    });
    e.append(mv);
  } else if (a.summarizing) e.append(el('div', 'hint', 'Reading the project to suggest next moves…'));
  if (!o.noInput) {
    const f = el('form', 'qmsg'), i = el('input'), s = el('button', 'btn secondary sm', 'Send');
    i.placeholder = a.screen ? 'Your answer…' : 'Message…'; i.autocomplete = 'off'; i.dataset.key = 'msg:' + id; i.enterKeyHint = 'send';
    f.append(i, s);
    f.onsubmit = (ev) => {
      ev.preventDefault();
      const inp = ev.target.querySelector('input'), t = inp.value.trim(); if (!t) return;
      inp.value = ''; sendNow(id, t.length > 60 ? t.slice(0, 57) + '…' : t, t);
    };
    e.append(f);
  }
  return e;
}

// One agent on the board. Tapping anywhere that is not a control opens its page.
function agentCard(s) {
  const id = s.id, a = (last?.agents || {})[id] || {}, b = a.brief || {}, g = group(s);
  const c = el('article', 'acard g-' + g + ' k-' + kind(s));
  c.dataset.id = id;
  c.onclick = (ev) => { if (ev.target.closest('button,a,input,form,select,textarea,pre')) return; location.hash = '#/a/' + id; };
  const head = el('div', 'ahead');
  head.append(el('span', 'aname', s.name));
  const meta = el('div', 'ameta'); meta.append(statusEl(s));
  const ph = phaseEl(b.phase); if (ph) meta.append(ph);
  const t = s.mtime || s.updated; if (t) meta.append(el('span', 'when', ago(t)));
  if (a.summarizing) meta.append(el('span', 'when upd', 'updating…'));
  head.append(meta);
  c.append(head, el('div', 'hl', headline(s)));
  if (b.why) c.append(el('div', 'why', b.why));
  const nd = needsOf(id); if (nd) { const n = el('div', 'needs'); n.append(el('b', '', 'Needs you'), el('span', '', nd)); c.append(n); }
  const fc = factChips(id); if (fc) c.append(fc);
  c.append(nextBox(id));
  return c;
}

// Claude sessions that were terminated (terminal killed, server restarted, crash) rather than quit.
// Restart resumes one in a new terminal (claude --resume) and opens it.
function endedBox(items) {
  const e = el('details', 'ended');
  if (endedOpen) e.setAttribute('open', '');
  const top = el('summary', 'endsum'), all = el('button', 'btn ghost sm', 'Dismiss all');
  const ttl = el('span', 'sech'); ttl.append('Terminated sessions ', el('span', 'count', String(items.length)));
  top.append(ttl, all);
  top.onclick = (ev) => { if (ev.target.closest('button')) return; endedOpen = !endedOpen; };
  all.onclick = async (ev) => {
    ev.preventDefault();
    if (!confirm(`Dismiss all ${items.length} terminated sessions? They can no longer be restarted from here.`)) return;
    const b = ev.currentTarget; b.disabled = true; const t = toast(`Dismissing ${items.length}…`, { kind: 'busy' });
    let bad = 0; for (const x of items) if (!(await act('dismiss_session', { sid: x.sid })).ok) bad++;
    b.disabled = false; t.set(bad ? `${bad} could not be dismissed` : 'All dismissed', bad ? 'bad' : 'ok');
  };
  e.append(top);
  const list = el('div', 'endlist');
  for (const x of items) {
    const r = el('div', 'endrow'), info = el('div', 'info');
    info.append(el('div', 'ename', x.name || x.id), el('div', 'sub', `${x.cwd} · ended ${ago(x.ended)}`));
    if (x.lastPrompt) info.append(el('div', 'etext', 'Asked: ' + x.lastPrompt.slice(0, 160)));
    if (x.lastPara) info.append(el('div', 'etext', 'Reply: ' + x.lastPara));
    const row = el('div', 'eacts'), go = el('button', 'btn secondary sm', 'Restart'), no = el('button', 'btn ghost sm', 'Dismiss');
    go.onclick = async (ev) => {
      const w = window.open('about:blank', '_blank'); // opened inside the tap, or popup blockers stop it
      const j = await doAct('restart_session', { sid: x.sid }, undefined, { btn: ev.currentTarget, busy: `Restarting ${x.name || x.id}…`, done: 'Restarted' });
      if (j.ok && j.terminal) { if (w) w.location = consoleUrl(j.terminal); else location.href = consoleUrl(j.terminal); } else w?.close();
    };
    no.onclick = (ev) => doAct('dismiss_session', { sid: x.sid }, undefined, { btn: ev.currentTarget, busy: 'Dismissing…', done: 'Dismissed' });
    row.append(go, no); r.append(info, row); list.append(r);
  }
  e.append(list);
  return e;
}

// The board: "Needs you", "Working", "Idle", each most recently active first, then the recovery list.
function boardTree(fleet) {
  const S = [...fleet.sessions].sort((a, b) => (b.mtime || b.updated || 0) - (a.mtime || a.updated || 0));
  const root = el('div', 'boardtree');
  if (!S.length) root.append(el('p', 'empty', 'No Claude sessions are running.'));
  for (const [g, label] of [['needs', 'Needs you'], ['working', 'Working'], ['idle', 'Idle']]) {
    const list = S.filter((s) => group(s) === g); if (!list.length) continue;
    const sec = el('section', 'bsec s-' + g), h = el('h2', 'sech');
    h.append(el('i', 'gdot'), label + ' ', el('span', 'count', String(list.length)));
    const grid = el('div', 'grid'); for (const s of list) grid.append(agentCard(s));
    sec.append(h, grid); root.append(sec);
  }
  if (last?.ended?.length) root.append(endedBox(last.ended));
  return root;
}

// Patch the live DOM to match a freshly built tree instead of replacing it, so a box you are typing in keeps
// its text, focus, cursor and on-screen keyboard however often the board updates.
function morph(old, nw) {
  if (old.nodeType === 3 || nw.nodeType === 3) { if (old.nodeType === 3 && nw.nodeType === 3) { if (old.data !== nw.data) old.data = nw.data; return old; } old.replaceWith(nw); return nw; }
  if (old.tagName !== nw.tagName || (old.dataset?.id && nw.dataset?.id && old.dataset.id !== nw.dataset.id)) { old.replaceWith(nw); return nw; }
  const key = old.dataset?.key; // read before the attributes are copied over
  if (old.className !== nw.className) old.className = nw.className;
  for (const a of [...old.attributes]) if (a.name !== 'class' && a.name !== 'value' && !nw.hasAttribute(a.name)) old.removeAttribute(a.name);
  for (const a of nw.attributes) if (a.name !== 'class' && a.name !== 'value' && old.getAttribute(a.name) !== a.value) old.setAttribute(a.name, a.value);
  for (const h of ['onclick', 'onsubmit', 'oninput', 'onkeydown']) old[h] = nw[h];
  if (old.disabled !== nw.disabled) old.disabled = nw.disabled;
  if (old.tagName === 'INPUT' || old.tagName === 'TEXTAREA') {
    if (old.placeholder !== nw.placeholder) old.placeholder = nw.placeholder;
    if (key !== nw.dataset.key) old.value = nw.value; // a different box now: take its text
    return old;
  }
  const o = [...old.childNodes], n = [...nw.childNodes];
  n.forEach((c, i) => { if (o[i]) morph(o[i], c); else old.append(c); });
  for (let i = n.length; i < o.length; i++) o[i].remove();
  return old;
}

// Which voice the briefing will use: the server's neural one (plays with the phone locked) or the browser's.
let srv = null; // the server's own voice list (macOS), when it has one
function vstatus(v) {
  const t = $('vstat'), x = v?.state;
  const had = srv?.voices?.length; srv = v?.voices?.length ? v : null; if (!!srv !== !!had || srv) window.fillVoices?.();
  t.textContent = x === 'ready' && srv ? `Voice: ${srv.voice} (plays with the screen locked)` : x === 'ready' ? 'Voice: neural (plays with the screen locked)' : x === 'installing' ? 'Voice: installing the neural voice (~110 MB)…'
    : x === 'failed' ? `Voice: install failed (${v.error}). Using the browser voice.` : x === 'broken' ? `Voice: neural voice is installed but failed to run (${v.error}). Using the browser voice.` : x === 'unsupported' ? 'Voice: no neural voice for this machine. Using the browser voice.'
    : 'Voice: browser voice (the server has not started the neural install; restart it or retry)';
  if (x === 'failed' || x === 'unknown') { const b = el('button', 'btn ghost sm', 'Retry install'); b.onclick = (ev) => doAct('voice_install', {}, undefined, { btn: ev.currentTarget, busy: 'Installing voice…', done: 'Install started' }); t.append(' ', b); }
}

function route() { const m = location.hash.match(/^#\/a\/([\w-]+)$/); return m ? m[1] : null; }

function render(s) {
  last = s;
  window.deckUpdate?.();
  window.talkUpdate?.(s.talk);
  vstatus(s.voice);
  window.boardBadge?.(s);
  const id = route(), onBoard = !id && !!window.isBoardRoute?.();
  $('board').hidden = !!id || onBoard; $('agent').hidden = !id; $('bpage').hidden = !onBoard;
  if (id) return renderAgent(s, id);
  shownAgent(null);
  if (onBoard) return window.renderBoard(s);
  const sum = $('summary');
  sum.textContent = s.summary || (s.running ? 'Manager is starting…' : 'Manager is off. Showing a plain overview.');
  sum.classList.toggle('open', overviewOpen);
  $('err').textContent = s.error ? 'Manager error: ' + s.error : actErr;
  $('m-run').firstChild.textContent = s.running ? 'Stop manager' : 'Start manager';
  const tree = boardTree(s.fleet), ui = $('ui');
  if (ui.firstChild) morph(ui.firstChild, tree); else ui.append(tree);
  const busy = $('busy'); busy.hidden = !s.busy;
  if (s.busy) busy.lastChild.textContent = s.busy.reason === 'user' ? 'Thinking about your message…' : 'Updating…';
  const log = $('log'), grew = log.children.length !== (s.log || []).length;
  log.replaceChildren(...(s.log || []).map((m) => el('div', 'm ' + m.who, m.text)));
  if (grew && log.contains(document.activeElement)) log.lastChild?.scrollIntoView({ block: 'nearest' });
}

window.addEventListener('hashchange', () => { rerender(); window.scrollTo(0, 0); });

function go() {
  const es = new EventSource('events');
  es.onopen = () => { $('dot').className = 'dot'; $('conn').textContent = 'live'; };
  es.onerror = () => { $('dot').className = 'dot off'; $('conn').textContent = 'reconnecting'; };
  // Snapshots arrive on every poll; draw at most once a frame, and not at all when nothing changed.
  let pend = null, prev = '';
  es.onmessage = (e) => {
    const v = JSON.parse(e.data); if (v.type !== 'STATE_SNAPSHOT') return;
    if (e.data === prev) return; prev = e.data;
    if (!pend) requestAnimationFrame(() => { const x = pend; pend = null; render(x); });
    pend = v.snapshot;
  };
}
go();
// Relative times ("3 min ago") and the optimistic lines age even when nothing new arrives.
setInterval(rerender, 30000);

$('summary').onclick = () => { overviewOpen = !overviewOpen; $('summary').classList.toggle('open', overviewOpen); };

$('msg').onsubmit = async (e) => {
  e.preventDefault(); const i = e.target.t, t = i.value.trim(); if (!t) return;
  i.value = ''; $('log').append(el('div', 'm you', t));
  const j = await doAct('message', {}, t, { btn: e.target.querySelector('button'), busy: 'Sending to the manager…', done: 'The manager is on it' });
  if (!j.ok) i.value = t;
};
$('tellall').onsubmit = async (e) => {
  e.preventDefault(); const i = e.target.t, t = i.value.trim(); if (!t) return;
  i.value = '';
  const j = await doAct('tell_all', {}, t, { btn: e.target.querySelector('button'), busy: 'Telling idle agents…', done: (r) => (r.told != null ? `Told ${r.told} idle agent(s)` : 'Sent to idle agents') });
  if (!j.ok) i.value = t;
};

// Popovers: the ⋯ menu and the Listen menu; a tap outside closes them.
const pops = [['more', 'more-menu'], ['listen', 'listen-pop']];
function closePops(except) { for (const [, p] of pops) if (p !== except) $(p).hidden = true; }
document.addEventListener('click', (e) => { if (!e.target.closest('.pop,#more,#listen')) closePops(); });
$('more').onclick = () => { const m = $('more-menu'); closePops('more-menu'); m.hidden = !m.hidden; };
$('more-menu').onclick = async (e) => {
  const b = e.target.closest('button[data-m]'); if (!b) return;
  const m = b.dataset.m; $('more-menu').hidden = true;
  if (m === 'run') { const on = last?.running; return doAct(on ? 'stop' : 'start', {}, undefined, { busy: on ? 'Stopping the manager…' : 'Starting the manager…', done: on ? 'Manager stopped' : 'Manager started' }); }
  const msg = { refresh: ['Refreshing…', 'Refresh requested'], continue_all: ['Asking idle agents to continue…', (j) => (j.sent != null ? `Sent to ${j.sent} agent(s)` : j.told != null ? `Sent to ${j.told} agent(s)` : 'Idle agents are continuing')],
    inform_agents: ['Telling agents…', (j) => `Told ${j.told ?? 0} idle agent(s)`], board_tell: ['Telling agents about the board…', (j) => `Told ${j.told ?? 0} idle agent(s)`], reload: ['Reloading the manager…', 'Manager reloading'] }[m] || ['Working…', 'Done'];
  doAct(m, {}, undefined, { busy: msg[0], done: msg[1] });
};

$('about').onclick = async () => {
  $('more-menu').hidden = true;
  const d = $('about-dlg'), body = $('about-body'); body.textContent = 'Checking…'; d.showModal();
  const a = await fetch('api/about').then((r) => r.json()).catch(() => ({ error: 'unreachable' }));
  if (a.error && !a.version) { body.textContent = 'Could not check: ' + a.error; return; }
  const short = (c) => (c ? String(c).slice(0, 7) : 'unknown');
  const state = !a.latest ? 'Latest version unknown (offline?).' : a.available ? 'A newer version is available.' : 'You are up to date.';
  body.replaceChildren(el('p', '', `Running: v${a.version} (${short(a.installed)})`), el('p', '', `Latest: ${short(a.latest)}`), el('p', a.available ? 'err' : 'mut', state));
};
$('about-close').onclick = () => $('about-dlg').close();

// Spoken briefing: "Full summary" tells the whole story; "What's new" only what changed since the last listen.
// Speech must be started from the tap itself (iOS), so we prime the synthesizer before waiting on the server.
(() => {
  const listen = $('listen'), pop = $('listen-pop'), full = $('vfull'), news = $('vnew'), txt = $('vtext'), ss = window.speechSynthesis;
  const get = () => { try { return Number(localStorage.getItem('voiceAt')) || 0; } catch { return 0; } };
  const set = (t) => { try { localStorage.setItem('voiceAt', String(t)); } catch {} };
  let playing = false, writing = false;
  // The built-in voices vary a lot: the best ones are "Enhanced/Premium/Siri/Natural/Neural" ones, which are free
  // but have to be installed on the phone (iOS: Settings > Accessibility > Spoken Content > Voices).
  const BAD = /compact|fred|albert|zarvox|bahh|bells|boing|bubbles|cellos|deranged|hysterical|organ|trinoids|whisper|wobble|superstar|jester|junior|kathy|princess|ralph|bad news|good news/i;
  const score = (v) => (/^en/i.test(v.lang) ? 0 : -100) - (BAD.test(v.name) ? 50 : 0) + (/premium/i.test(v.name) ? 40 : 0) + (/enhanced/i.test(v.name) ? 30 : 0)
    + (/natural|neural|online/i.test(v.name) ? 35 : 0) + (/siri/i.test(v.name) ? 25 : 0) + (/google/i.test(v.name) ? 15 : 0) + (/^(ava|zoe|evan|nathan|allison|samantha|serena|daniel|moira|karen|aaron|nicky)\b/i.test(v.name) ? 10 : 0)
    + (/^en[-_]US/i.test(v.lang) ? 3 : 0) + (v.localService ? 1 : 0);
  const voices = () => (ss?.getVoices() || []).filter((v) => !BAD.test(v.name) || /premium|enhanced/i.test(v.name)).sort((a, b) => score(b) - score(a));
  const chosen = () => { let n = ''; try { n = localStorage.getItem('voiceName') || ''; } catch {} const all = voices(); return all.find((v) => v.name === n) || all[0]; };
  const sel = $('vpick');
  let key = '';
  const fill = () => {
    if (srv) { // the server speaks: choose among the voices installed on its machine
      const k = srv.voices.map((v) => v.name).join('|') + '\n' + srv.voice;
      if (k === key) return; key = k;
      sel.replaceChildren(...srv.voices.map((v) => { const o = el('option', '', v.name + (/^en/i.test(v.lang) ? '' : ` (${v.lang})`) + (/premium|enhanced/i.test(v.name) ? ' ★' : '')); o.value = v.name; o.selected = v.name === srv.voice; return o; }));
      return;
    }
    key = ''; const all = voices(), cur = chosen(); sel.replaceChildren(...all.map((v) => { const o = el('option', '', v.name + (/^en/i.test(v.lang) ? '' : ` (${v.lang})`) + (/premium|enhanced|natural|neural|siri/i.test(v.name) ? ' ★' : '')); o.value = v.name; o.selected = v === cur; return o; }));
  };
  window.fillVoices = fill;
  if (ss) { fill(); ss.onvoiceschanged = fill; }
  sel.onchange = async () => {
    if (srv) { // tell the server, then play a sample in the new voice
      au.src = SILENT; au.play().catch(() => {});
      const r = await act('voice_set', { name: sel.value });
      if (r.audio) play(r.audio); else if (!r.ok) toast('Could not change the voice: ' + r.error, { kind: 'bad' });
      return;
    }
    try { localStorage.setItem('voiceName', sel.value); } catch {} if (ss) { ss.cancel(); const u = new SpeechSynthesisUtterance('Hello, this is how I sound.'); u.voice = chosen(); ss.speak(u); } };
  const label = () => {
    listen.classList.toggle('on', playing); listen.disabled = writing;
    listen.replaceChildren(...(writing ? [el('i', 'spin'), document.createTextNode('Writing…')] : [document.createTextNode(playing ? '■ Stop' : '▶ Listen')]));
    window.onVoiceState?.(playing);
  };
  label();
  const au = $('vaudio'), SILENT = 'data:audio/wav;base64,UklGRiQAAAAXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
  const stop = () => { playing = false; ss?.cancel(); au.pause(); au.currentTime = 0; label(); };
  au.onended = au.onerror = () => { if (au.src && !au.src.startsWith('data:')) { playing = false; label(); } };
  // Recorded audio keeps playing with the screen locked or another app open (speech synthesis does not).
  const play = async (url) => {
    au.src = url; playing = true; label();
    try {
      await au.play();
      if (navigator.mediaSession) {
        navigator.mediaSession.metadata = new MediaMetadata({ title: 'Claude Manager summary', artist: 'Remote Terminal' });
        navigator.mediaSession.setActionHandler('play', () => { au.play(); playing = true; label(); });
        navigator.mediaSession.setActionHandler('pause', () => { au.pause(); playing = false; label(); });
      }
      return true;
    } catch { playing = false; label(); return false; }
  };
  const say = (text) => {
    if (!ss) return;
    ss.cancel(); playing = true; label();
    // short chunks: some phones cut a long utterance off after about fifteen seconds
    const parts = text.match(/[^.!?]+[.!?]*\s*/g) || [text];
    parts.forEach((p, i) => { const u = new SpeechSynthesisUtterance(p.trim()); const v = chosen(); if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'en-US'; u.rate = 0.98; if (i === parts.length - 1) u.onend = u.onerror = () => { playing = false; label(); }; ss.speak(u); });
  };
  // Shared with the talk sheet (talk.js): the same voice, the same stop.
  const prime = () => { if (ss) { ss.cancel(); ss.speak(new SpeechSynthesisUtterance('')); } au.src = SILENT; au.play().catch(() => {}); };
  window.voiceOut = { play, say, stop, prime, playing: () => playing };
  async function run(since) {
    if (ss) { ss.cancel(); ss.speak(new SpeechSynthesisUtterance('')); } // unlock audio inside the tap
    au.src = SILENT; au.play().catch(() => {});
    writing = true; label(); full.disabled = news.disabled = true;
    txt.hidden = false; txt.textContent = since ? 'Writing what changed…' : 'Writing the summary…';
    const at = Date.now();
    const r = await act('voice', { since });
    writing = false; full.disabled = news.disabled = false; label();
    if (!r.ok) { txt.textContent = 'Could not write the summary: ' + r.error; toast('Could not write the summary: ' + r.error, { kind: 'bad', ms: 6000 }); return; }
    set(at); txt.textContent = r.text;
    if (!(r.audio && await play(r.audio))) say(r.text);
  }
  listen.onclick = () => { if (playing) { stop(); return; } closePops('listen-pop'); pop.hidden = !pop.hidden; };
  full.onclick = () => run(0);
  news.onclick = () => run(get());
})();
