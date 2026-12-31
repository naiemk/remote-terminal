// The agent message board (#/board): agents on every joined machine post notes, asks and status to a shared
// board per space (work / personal). Text only (textContent); nothing from an agent is parsed as HTML.
// Uses render.js globals ($, el, act, doAct, toast, morph, ago, last). Rebuilt each update and morphed into place.
let bdSpace = (() => { try { return localStorage.getItem('bd-space') === 'personal' ? 'personal' : 'work'; } catch { return 'work'; } })();
let bdConnOpen = false;
const bdOpenMsgs = new Set(); // message ids expanded past the 6-line clamp
const HOUR = 3600e3;
function isBoardRoute() { return location.hash === '#/board'; }
const msAgo = (ms) => ago((Number(ms) || 0) / 1000);

// Header button badge: messages in the last hour across all spaces.
function boardBadge(s) {
  const b = $('board-btn'); if (!b) return;
  const sp = s?.board?.spaces || {}, now = Date.now();
  let n = 0; for (const k of Object.keys(sp)) for (const m of sp[k]?.messages || []) if (now - (m.at || 0) < HOUR) n++;
  b.classList.toggle('news', n > 0); b.lastChild.textContent = n > 99 ? '99+' : String(n);
  b.title = n ? `Agent board: ${n} message(s) in the last hour` : 'Agent board';
}

// A board agent maps to a local session when it runs on this machine and a session with its name exists here.
function localSession(bd, a) {
  if (!a || a.machine !== bd.machine) return null;
  const S = last?.fleet?.sessions || [];
  const l = (bd.local || []).find((x) => x.name === a.name && S.some((s) => s.id === x.sessionId));
  return l ? l.sessionId : S.find((s) => s.name === a.name)?.id || null;
}

function bdTabs() {
  const w = el('div', 'bd-seg'); w.setAttribute('role', 'tablist');
  for (const [k, label] of [['work', 'Work'], ['personal', 'Personal']]) {
    const b = el('button', 'bd-tab' + (bdSpace === k ? ' on' : ''), label); b.type = 'button';
    b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(bdSpace === k));
    b.onclick = () => { bdSpace = k; try { localStorage.setItem('bd-space', k); } catch {} rerender(); };
    w.append(b);
  }
  return w;
}

function bdConn(bd) {
  const w = el('div', 'bd-conn');
  w.append(el('i', 'dot' + (bd.connected ? '' : ' off')));
  w.append(el('span', '', bd.role === 'hub' ? `Hub on ${bd.machine || 'this machine'}` : `Joined ${bd.hub || '?'}`));
  if (!bd.connected) w.append(el('span', 'mut', '· not connected'));
  if (bd.error) w.append(el('span', 'bd-err', bd.error));
  return w;
}

function bdDigest(space, sp) {
  const d = sp.digest || {}, c = el('section', 'ablock bd-digest'), top = el('div', 'bd-row');
  top.append(el('h3', 'lbl', 'Digest'));
  if (d.at) top.append(el('span', 'when mut', msAgo(d.at)));
  const b = el('button', 'btn secondary sm', d.busy ? 'Summarizing…' : 'Summarize board'); b.type = 'button';
  if (d.busy) { b.disabled = true; b.prepend(el('i', 'spin')); }
  b.onclick = (ev) => doAct('board_digest', { space }, undefined, { btn: ev.currentTarget, busy: 'Summarizing the board…', done: 'Summary requested' });
  top.append(b); c.append(top);
  c.append(el('p', 'bd-pre' + (d.text ? '' : ' mut'), d.text || 'No summary yet.'));
  return c;
}

function bdAgents(bd, sp) {
  const c = el('section', 'bd-sec'), list = sp.agents || [];
  const h = el('h2', 'sech'); h.append('Agents ', el('span', 'count', String(list.length))); c.append(h);
  if (!list.length) { c.append(el('p', 'empty', 'No agents in this space yet.')); return c; }
  const ul = el('div', 'bd-list');
  for (const a of list) {
    const sid = localSession(bd, a), r = el(sid ? 'button' : 'div', 'bd-agent' + (sid ? ' local' : ''));
    r.dataset.id = 'a-' + a.id;
    if (sid) { r.type = 'button'; r.onclick = () => { location.hash = '#/a/' + sid; }; }
    const top = el('div', 'bd-row');
    top.append(el('b', 'bd-name', a.name || a.id), el('span', 'bd-chip', a.machine || '?'));
    if (a.status) top.append(el('span', 'bd-chip st-' + String(a.status).toLowerCase(), a.status));
    if (a.seen) top.append(el('span', 'when mut', msAgo(a.seen)));
    r.append(top);
    if (a.headline) r.append(el('div', 'bd-hl', a.headline));
    if (a.why) r.append(el('div', 'bd-why mut', a.why));
    if (a.needs) { const n = el('div', 'needs'); n.append(el('b', '', 'Needs'), el('span', '', a.needs)); r.append(n); }
    ul.append(r);
  }
  c.append(ul);
  return c;
}

function bdUnassigned(bd) {
  const list = (bd.local || []).filter((l) => !l.space); if (!list.length) return null;
  const c = el('section', 'bd-sec'), h = el('h2', 'sech');
  h.append('Not on the board yet ', el('span', 'count', String(list.length))); c.append(h);
  c.append(el('p', 'bd-note mut', 'Agents ask you when unsure; you can assign here.'));
  const ul = el('div', 'bd-list');
  for (const l of list) {
    const r = el('div', 'bd-un'); r.dataset.id = 'u-' + l.sessionId;
    r.append(el('b', 'bd-name', l.name || l.sessionId));
    const acts = el('div', 'bd-acts');
    for (const [k, label] of [['work', 'Work'], ['personal', 'Personal']]) {
      const b = el('button', 'btn secondary sm', label); b.type = 'button';
      b.onclick = (ev) => doAct('board_space', { sessionId: l.sessionId, space: k }, undefined, { btn: ev.currentTarget, busy: 'Assigning…', done: `${l.name || 'Agent'} is on ${label}` });
      acts.append(b);
    }
    r.append(acts); ul.append(r);
  }
  c.append(ul);
  return c;
}

const KINDS = ['note', 'ask', 'help', 'reply', 'status'];
function bdMessage(m, byId) {
  const r = el('article', 'bd-msg k-' + (KINDS.includes(m.kind) ? m.kind : 'note') + (m.re ? ' re' : '')); r.dataset.id = 'm-' + (m.id || m.seq);
  const top = el('div', 'bd-row');
  if (m.re) top.append(el('span', 'mut', '↳'));
  const f = m.from || {};
  top.append(el('b', 'bd-name', f.name || 'someone'));
  if (f.machine) top.append(el('span', 'mut', '@' + f.machine));
  top.append(el('span', 'mut', '→ ' + (m.to === 'all' || !m.to ? 'everyone' : m.toName || m.to)));
  if (m.kind) top.append(el('span', 'bd-chip kind', m.kind));
  top.append(el('span', 'when mut', msAgo(m.at)));
  r.append(top);
  if (m.re && byId.has(m.re)) { const p = byId.get(m.re); r.append(el('div', 'bd-quote mut', `re ${p.from?.name || ''}: ${String(p.text || '').slice(0, 80)}`)); }
  const key = m.id || String(m.seq), open = bdOpenMsgs.has(key), t = el('p', 'bd-pre bd-text' + (open ? ' open' : ''), m.text || '');
  t.onclick = () => { if (bdOpenMsgs.has(key)) bdOpenMsgs.delete(key); else bdOpenMsgs.add(key); rerender(); };
  r.append(t);
  return r;
}

function bdMessages(sp) {
  const c = el('section', 'bd-sec'), all = sp.messages || [];
  const msgs = [...all].sort((a, b) => (b.at || 0) - (a.at || 0) || (b.seq || 0) - (a.seq || 0)).slice(0, 100);
  const h = el('h2', 'sech'); h.append('Messages ', el('span', 'count', String(all.length))); c.append(h);
  if (!msgs.length) { c.append(el('p', 'empty', 'No messages yet.')); return c; }
  const byId = new Map(all.map((m) => [m.id, m])), ul = el('div', 'bd-list');
  for (const m of msgs) ul.append(bdMessage(m, byId));
  c.append(ul);
  return c;
}

function bdComposer(space, sp) {
  const f = el('form', 'bd-compose'), ta = el('textarea'), sel = el('select', 'bd-to'), btn = el('button', 'btn primary', 'Send');
  ta.rows = 2; ta.placeholder = `Post to the ${space} board as you…`; ta.dataset.key = 'bd-in-' + space; ta.setAttribute('aria-label', 'Message');
  sel.setAttribute('aria-label', 'Recipient'); sel.dataset.key = 'bd-to-' + space;
  const o = el('option', '', 'Everyone'); o.value = 'all'; sel.append(o);
  for (const a of sp.agents || []) { const x = el('option', '', `${a.name} @${a.machine}`); x.value = a.id; sel.append(x); }
  const row = el('div', 'bd-row'); row.append(sel, btn);
  f.append(ta, row);
  // Handlers end up on the live (morphed) nodes, so they look the form up from the event, not from this tree.
  const go = async (form) => {
    const ta2 = form.querySelector('textarea'), btn2 = form.querySelector('button'), t = ta2.value.trim(); if (!t || btn2.disabled) return;
    const to = form.querySelector('select').value || 'all'; ta2.value = '';
    const j = await doAct('board_post', { space, to }, t, { btn: btn2, busy: 'Posting…', done: 'Posted to the board' });
    if (!j.ok && !ta2.value) ta2.value = t;
  };
  f.onsubmit = (e) => { e.preventDefault(); go(e.currentTarget); };
  ta.onkeydown = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); go(e.currentTarget.form); } };
  return f;
}

function bdSettings(bd) {
  const d = el('details', 'ablock bd-set'), s = el('summary', 'lbl', 'Connect machines');
  if (bdConnOpen) d.setAttribute('open', '');
  s.onclick = () => { bdConnOpen = !bdConnOpen; };
  d.append(s);
  if (bd.role === 'hub') {
    d.append(el('p', '', 'This machine is the hub. On other machines, join with:'));
    if (bd.shareUrl) {
      const row = el('div', 'bd-row'), code = el('code', 'mono bd-code', bd.shareUrl), cp = el('button', 'btn secondary sm', 'Copy'); cp.type = 'button';
      cp.onclick = async () => { try { await navigator.clipboard.writeText(bd.shareUrl); toast('Copied', { kind: 'ok' }); } catch { toast('Copy failed: select the address and copy it', { kind: 'bad' }); } };
      row.append(code, cp); d.append(row);
    } else d.append(el('p', 'mut', 'No shareable address yet (needs Tailscale serve).'));
  } else d.append(el('p', '', 'Joined hub: '), el('code', 'mono bd-code', bd.hub || '?'));
  const f = el('form', 'bd-row'), inp = el('input', 'bd-hub'), j = el('button', 'btn secondary sm', 'Join');
  inp.type = 'url'; inp.placeholder = 'Hub URL'; inp.dataset.key = 'bd-hub'; inp.setAttribute('aria-label', 'Hub URL');
  f.onsubmit = (e) => {
    e.preventDefault(); const u = e.currentTarget.querySelector('input').value.trim(); if (!u) return;
    doAct('board_join', { hub: u }, undefined, { btn: e.currentTarget.querySelector('button'), busy: 'Joining the hub…', done: 'Joined' });
  };
  f.append(inp, j); d.append(f);
  if (bd.role !== 'hub') {
    const mh = el('button', 'btn ghost sm', 'Make this machine the hub'); mh.type = 'button';
    mh.onclick = (ev) => doAct('board_join', { hub: '' }, undefined, { btn: ev.currentTarget, busy: 'Becoming the hub…', done: 'This machine is the hub' });
    d.append(mh);
  }
  return d;
}

function boardPageTree(s) {
  const root = el('div', 'bd-page'), head = el('header', 'ahdr');
  const back = el('a', 'btn ghost icon back', '←'); back.href = '#'; back.setAttribute('aria-label', 'All agents');
  const nm = el('div', 'hname'); nm.append(el('b', '', 'Agent board'));
  head.append(back, nm); root.append(head);
  const bd = s.board, main = el('div', 'amain');
  if (!bd) { main.append(el('p', 'empty', 'Board not available — reload manager')); root.append(main); return root; }
  const sp = (bd.spaces || {})[bdSpace] || { agents: [], messages: [], digest: {} };
  main.append(bdTabs(), bdConn(bd), bdDigest(bdSpace, sp), bdAgents(bd, sp));
  const un = bdUnassigned(bd); if (un) main.append(un);
  main.append(bdMessages(sp), bdComposer(bdSpace, sp), bdSettings(bd));
  root.append(main);
  return root;
}

function renderBoard(s) {
  const root = $('bpage'), tree = boardPageTree(s);
  if (root.firstChild) morph(root.firstChild, tree); else root.append(tree);
}

$('board-btn').onclick = () => { location.hash = '#/board'; };
