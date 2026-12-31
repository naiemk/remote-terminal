// One agent's page (#/a/<id>): where it stands, what changed, what to do next, and the conversation with it.
// Text only (textContent); nothing from an agent or a model is parsed as HTML. Uses render.js globals.
let shown = null, seen = 0;
function shownAgent(v) { shown = v; }

// Where a message to an agent is right now: received by the manager, forwarded, delivered, being worked on, done.
const STAGES = ['received', 'forwarding', 'delivered', 'working', 'done'];
function stageBar(m) {
  const w = el('div', 'stages');
  const st = m.state === 'delivered' || m.state === 'forwarding' || m.state === 'received' || m.state === 'working' || m.state === 'done' ? m.state : m.state === 'waiting' ? 'working' : m.state === 'ended' ? 'done' : null;
  const at = STAGES.indexOf(st);
  const names = { received: 'Received', forwarding: 'Forwarding', delivered: 'Delivered', working: 'Working', done: 'Done' };
  if (m.state === 'failed') { w.append(el('span', 'stg bad', '✕ Not delivered')); return w; }
  STAGES.forEach((n, i) => w.append(el('span', 'stg' + (i < at ? ' ok' : i === at ? (st === 'done' ? ' ok' : ' now') : ''), (i < at || (i === at && st === 'done') ? '✓ ' : '') + names[n])));
  if (m.state === 'waiting') w.append(el('span', 'stg bad', 'Waiting for you'));
  return w;
}

const block = (label, ...kids) => { const d = el('section', 'ablock'); d.append(el('h3', 'lbl', label), ...kids); return d; };

// The page body, rebuilt each update and morphed into place so scroll and selection survive.
function agentMain(s, a, chat) {
  const b = chat.brief || {}, f = b.facts || {}, main = el('div', 'amain');
  // Where it stands
  const top = el('div', 'atop');
  const meta = el('div', 'ameta'); meta.append(statusEl(a)); const ph = phaseEl(b.phase); if (ph) meta.append(ph);
  if (a.mtime) meta.append(el('span', 'when', 'active ' + ago(a.mtime)));
  top.append(meta, el('h2', 'ahl', headline(a)));
  if (b.why) top.append(el('div', 'why', b.why));
  top.append(el('div', 'sub', `${a.cwd} · ${a.terminal ? 'Remote Terminal' : 'outside Remote Terminal'}`));
  const nd = needsOf(a.id); if (nd) { const n = el('div', 'needs'); n.append(el('b', '', 'Needs you'), el('span', '', nd)); top.append(n); }
  if (f.question && f.question !== nd) { const n = el('div', 'needs q'); n.append(el('b', '', 'Question'), el('span', '', f.question)); top.append(n); }
  if (chat.screen) top.append(el('pre', 'screen', chat.screen));
  main.append(top);

  // Story
  if (chat.summarizing && !b.at) { const w = el('div', 'wait'); w.append(el('i', 'spin'), el('span', '', 'Reading the project and its recent work…')); main.append(w); }
  const story = b.story || b.about || b.task || chat.summary || a.lastText;
  if (story) {
    const kids = [el('p', '', story)];
    if (!b.story && b.task && story !== b.task) kids.push(el('p', 'mut', 'Now: ' + b.task));
    const stale = b.for && a.mtime && a.mtime - b.for > 30;
    if (b.at) kids.push(el('p', 'fresh' + (stale ? ' stale' : ''), `Summary written ${ago(b.at / 1000)}` + (stale ? (chat.summarizing ? ' · updating now…' : ' · the agent has moved on since') : '')));
    main.append(block('Story', ...kids));
  }

  // Progress checklist
  const td = Array.isArray(f.todos) ? f.todos : [];
  if (td.length) {
    const n = td.filter((x) => x.status === 'done').length, ul = el('ul', 'todos');
    for (const t of td) { const li = el('li', 't-' + (t.status || 'todo')); li.append(el('i', 'tick', t.status === 'done' ? '✓' : t.status === 'doing' ? '' : ''), el('span', '', t.text)); ul.append(li); }
    const bar = el('i', 'tbar wide'), fill = el('i'); fill.style.width = Math.round((n / td.length) * 100) + '%'; bar.append(fill);
    const hd = el('div', 'tprog'); hd.append(bar, el('span', 'mut', `${n} of ${td.length} done`));
    main.append(block('Progress', hd, ul));
  }

  // Changes
  const ch = [];
  const fc = factChips(a.id, { noTodos: true }); if (fc) ch.push(fc);
  if (f.pr && f.pr.title) ch.push(el('p', '', `PR #${f.pr.number}: ${f.pr.title}${f.pr.state ? ` (${f.pr.state})` : ''}`));
  if (!Array.isArray(f.files) && Array.isArray(f.edited)) f.files = f.edited;
  if (Array.isArray(f.files) && f.files.length) { const ul = el('ul', 'files'); for (const x of f.files.slice(0, 12)) ul.append(el('li', 'mono', x)); if (f.files.length > 12) ul.append(el('li', 'mut', `+${f.files.length - 12} more`)); ch.push(ul); }
  const links = (Array.isArray(f.links) ? f.links : []).map(safeUrl).filter(Boolean);
  if (links.length) { const w = el('div', 'links'); for (const u of links.slice(0, 6)) { const l = el('a', 'mono', u.replace(/^https?:\/\//, '')); l.href = u; l.target = '_blank'; l.rel = 'noopener'; w.append(l); } ch.push(w); }
  if (b.done?.length) { const ul = el('ul', 'done'); for (const d of b.done) ul.append(el('li', '', d)); ch.push(el('div', 'lbl2', 'Done so far'), ul); }
  if (ch.length) main.append(block('Changes', ...ch));

  // Next moves, with why
  if ((b.next || []).length || queued.has(a.id) || sent.has(a.id)) main.append(block('Next moves', nextBox(a.id, { why: true, noInput: true })));

  // Conversation, newest at the bottom
  const tl = el('div', 'tl');
  if (b.chat) tl.append(el('div', 'hint ctx', 'Earlier: ' + b.chat));
  chat.msgs.forEach((m, i) => {
    if (m.who === 'you') { const x = el('div', 'm you', m.text); x.append(stageBar(m)); tl.append(x); }
    else if (m.who === 'progress') { const p = el('div', 'prog'); if (chat.pending && i === chat.msgs.length - 1) p.append(el('i', 'spin')); p.append(el('span', '', m.text)); tl.append(p); }
    else if (m.who === 'summary') { const c = el('div', 'm agent'); c.append(el('div', 'lbl2', 'Summary'), el('div', '', m.text)); tl.append(c); }
    else tl.append(el('div', 'hint', m.text));
  });
  const sl = sentLine(a.id); if (sl && !sl.error) tl.append(el('div', 'm you pending', sl.prompt));
  if (chat.pending && !(chat.msgs.length && chat.msgs[chat.msgs.length - 1].who === 'progress')) { const w = el('div', 'prog'); w.append(el('i', 'spin'), el('span', '', 'Working on it…')); tl.append(w); }
  if (!tl.childElementCount) tl.append(el('p', 'mut', 'No messages yet. Write below to give it work.'));
  main.append(block('Conversation', tl));
  return main;
}

function renderAgent(s, id) {
  const root = $('agent');
  const a = s.fleet.sessions.find((x) => x.id === id), chat = (s.agents || {})[id] || { msgs: [], pending: false, summary: '', summarizing: false };
  if (shown !== id) {
    shown = id; seen = 0; root.replaceChildren();
    const head = el('header', 'ahdr'); head.id = 'a-head';
    const main = el('div', 'amain'); main.id = 'a-main';
    const form = el('form', 'composer sticky'), input = el('textarea'), btn = el('button', 'btn primary send', 'Send');
    input.rows = 1; input.placeholder = 'Tell this agent what to do…'; input.id = 'a-in';
    input.oninput = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 160) + 'px'; };
    form.append(input, btn);
    const go = async () => {
      const t = input.value.trim(); if (!t || btn.disabled) return;
      input.value = ''; input.oninput();
      const j = await sendNow(id, t.length > 60 ? t.slice(0, 57) + '…' : t, t);
      if (!j.ok && !input.value) input.value = t;
    };
    form.onsubmit = (e) => { e.preventDefault(); go(); };
    input.onkeydown = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); go(); } };
    root.append(head, main, form);
    act('agent_open', { id });
  }
  const head = $('a-head'), main = $('a-main'), btn = root.querySelector('.send');
  const back = el('a', 'btn ghost icon back', '←'); back.href = '#'; back.setAttribute('aria-label', 'All agents');
  const nm = el('div', 'hname'); nm.append(el('b', '', a ? a.name : 'Agent'));
  if (a) nm.append(statusEl(a));
  const tools = el('div', 'htools');
  if (a?.terminal) {
    const open = el('a', 'btn secondary sm', 'Open terminal'); open.href = consoleUrl(a.terminal); open.target = '_blank'; open.rel = 'noopener';
    const kill = el('button', 'btn danger sm', 'Stop');
    kill.onclick = (ev) => { if (confirm(`Stop ${a.name}? Its terminal closes.`)) doAct('kill', { terminal: a.terminal }, undefined, { btn: ev.currentTarget, busy: `Stopping ${a.name}…`, done: 'Stopped' }); };
    tools.append(open, kill);
  }
  const nh = el('header', 'ahdr'); nh.id = 'a-head'; nh.append(back, nm, tools); morph(head, nh);
  if (!a) {
    morph(main, Object.assign(el('div', 'amain'), { id: 'a-main' })).append(el('p', 'empty', 'This agent has ended.'));
    btn.disabled = true; return;
  }
  const nm2 = agentMain(s, a, chat); nm2.id = 'a-main';
  if (!a.terminal) nm2.prepend(el('div', 'hint', 'Started outside Remote Terminal: you can message it here, but it can’t be opened or stopped here.'));
  morph(main, nm2);
  const total = chat.msgs.length + (chat.pending ? 1 : 0);
  if (total !== seen) {
    const first = !seen; seen = total;
    const nearEnd = window.innerHeight + window.scrollY > document.body.scrollHeight - 300;
    if (!first && nearEnd) main.querySelector('.tl')?.lastChild?.scrollIntoView({ block: 'nearest' });
  }
  btn.disabled = !!chat.pending;
  btn.replaceChildren(...(chat.pending ? [el('i', 'spin'), document.createTextNode('Working')] : [document.createTextNode('Send')]));
}
