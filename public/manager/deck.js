// The deck: one profile card per running agent, like a dating app. Scroll a card up for its story
// (about, done, now, next). Swipe right: out of the deck until the agent has something new.
// Swipe left: keep it; it goes to the back and is shown again. Uses render.js globals (last, el, ago,
// nextBox, factChips, needsOf, statusEl, morph, RANK, kind, consoleUrl).
(() => {
  const SEEN = 'deckSeen';
  const load = () => { try { return JSON.parse(localStorage.getItem(SEEN)) || {}; } catch { return {}; } };
  const save = (v) => { try { localStorage.setItem(SEEN, JSON.stringify(v)); } catch {} };
  let seen = load(), order = [], open = false;

  // What counts as "something new": a fresh summary, any transcript activity, or starting to wait on you.
  const stamp = (s) => Math.max(Math.floor(s.mtime || 0), Math.floor(((last?.agents || {})[s.id]?.brief?.at || 0) / 1000));
  const fresh = (s) => { const x = seen[s.id]; return !x || stamp(s) > x.k || (kind(s) === 'waiting' && x.st !== 'waiting'); };
  const sessions = () => last?.fleet?.sessions || [];
  const unseen = () => sessions().filter(fresh).sort((a, b) => (RANK[kind(a)] - RANK[kind(b)]) || ((b.mtime || 0) - (a.mtime || 0)));

  const btn = document.getElementById('deck-btn'), root = document.getElementById('deck'), stack = document.getElementById('deck-stack');
  const count = document.getElementById('deck-count');

  // Called on every board update: the header button shows how many agents have news, like a notification badge.
  window.deckUpdate = () => {
    if (location.hash === '#deck' && !open && sessions().length) { history.replaceState(null, '', location.pathname + location.search); show(); }
    const n = sessions().filter(fresh).length;
    btn.querySelector('b').textContent = n ? String(n) : '';
    btn.classList.toggle('news', n > 0);
    if (!open) return;
    const ids = new Set(sessions().map((s) => s.id));
    order = order.filter((id) => ids.has(id));
    for (const s of unseen()) if (!order.includes(s.id)) order.push(s.id); // new arrivals join at the back
    draw();
  };

  function show() {
    seen = load(); order = unseen().map((s) => s.id); open = true;
    root.hidden = false; document.body.classList.add('deck-open');
    stack.replaceChildren(); draw();
  }
  function hide() { open = false; root.hidden = true; document.body.classList.remove('deck-open'); }
  btn.onclick = show;
  document.getElementById('deck-close').onclick = hide;
  document.getElementById('deck-all').onclick = () => { seen = {}; save(seen); show(); };

  // ---- the card -------------------------------------------------------------------------------------
  const KIND = { feature: '✨', app: '📱', research: '🔬', bugfix: '🐛', ops: '⚙️', other: '💬' };
  const hue = (t) => { let h = 0; for (const c of String(t)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
  const dur = (sec) => { const m = Math.max(0, Math.round(sec / 60)); return m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`; };
  const svg = (tag, a) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const k in a) e.setAttribute(k, a[k]); return e; };

  // Activity over the last 12 hours, one bar per hour (agent turns), newest on the right.
  function spark(hours) {
    const max = Math.max(1, ...hours), s = svg('svg', { viewBox: '0 0 120 36', class: 'spark', role: 'img', 'aria-label': 'Activity, last 12 hours' });
    hours.forEach((v, i) => { const h = v ? Math.max(3, (v / max) * 32) : 1.5; s.append(svg('rect', { x: i * 10 + 1, y: 36 - h, width: 8, height: h, rx: 2, class: v ? 'on' : 'off' })); });
    return s;
  }
  // What the work has been: a stacked bar of tool calls by kind.
  function mix(tools) {
    const keys = ['edit', 'read', 'run', 'other'], tot = keys.reduce((n, k) => n + (tools?.[k] || 0), 0);
    const w = el('div', 'mix'), bar = el('div', 'mixbar'), leg = el('div', 'mixleg');
    for (const k of keys) {
      const v = tools?.[k] || 0; if (!v) continue;
      const seg = el('i', 'm-' + k); seg.style.width = (v / tot * 100) + '%'; bar.append(seg);
      const l = el('span'); l.append(el('i', 'm-' + k), `${k} ${Math.round(v / tot * 100)}%`); leg.append(l);
    }
    if (!tot) bar.append(el('i', 'm-none'));
    w.append(bar, leg);
    return w;
  }
  const sec = (label, ...kids) => { const e = el('section', 'dsec'); e.append(el('div', 'lbl', label), ...kids); return e; };

  function card(s, behind) {
    const a = (last?.agents || {})[s.id] || {}, b = a.brief || {}, p = a.profile || {};
    const e = el('article', 'dcard ' + kind(s) + (behind ? ' behind' : ''));
    e.dataset.id = s.id;
    if (behind) { e.append(el('div', 'dhero')); return e; }

    // Hero: the "photo", name, age (how long it has run) and where it lives.
    const hero = el('div', 'dhero'), h = hue(s.name);
    hero.style.background = `linear-gradient(135deg,hsl(${h} 70% 45%),hsl(${(h + 50) % 360} 70% 30%))`;
    const pic = el('div', 'dpic', KIND[b.kind] || KIND.other);
    const who = el('div', 'dwho');
    const nm = el('div', 'dname'); nm.append(el('span', '', s.name), el('span', 'dage', s.started ? dur(Date.now() / 1000 - s.started) : ''));
    who.append(nm, el('div', 'dtag', b.headline || b.title || 'Reading the session…'), ...(b.why ? [el('div', 'dwhy', b.why)] : []), el('div', 'dloc', `${s.cwd} · ${s.terminal ? 'Remote Terminal' : 'outside Remote Terminal'}`));
    const st = statusEl(s); st.classList.add('dbadge');
    hero.append(pic, st, who);
    e.append(hero);

    const body = el('div', 'dbody');
    const nd = needsOf(s.id); if (nd) { const n = el('div', 'needs'); n.append(el('b', '', 'Needs you'), el('span', '', nd)); body.append(n); }
    const fc = factChips(s.id); if (fc) body.append(fc);
    // Vital signs: activity, kind of work, and when it last did anything, with no model involved.
    const vit = el('div', 'dvitals');
    const sp = el('div', 'vbox'); sp.append(spark(p.hours || new Array(12).fill(0)), el('small', '', 'activity, last 12 h'));
    const mx = el('div', 'vbox'); mx.append(mix(p.tools), el('small', '', `${p.calls || 0} tool calls`));
    vit.append(sp, mx);
    const nums = el('div', 'dnums');
    for (const [v, l] of [[s.mtime ? ago(s.mtime) : '—', 'last active'], [p.lastReplyAt ? ago(p.lastReplyAt / 1000) : '—', 'last reply'], [String(p.prompts ?? '—'), 'recent prompts']]) { const n = el('div'); n.append(el('b', '', v), el('span', '', l)); nums.append(n); }
    body.append(vit, nums);

    // How current the words below are: a summary describes the transcript as it was when it was written.
    const stale = b.for && s.mtime && s.mtime - b.for > 30;
    body.append(el('div', 'dfresh' + (stale ? ' stale' : ''), !b.at ? (a.summarizing ? 'Writing the summary…' : b.task || b.text ? 'Summary age unknown (written by an older server).' : 'No summary yet.')
      : `Summary written ${ago(b.at / 1000)}` + (stale ? (a.summarizing ? ' · the agent has moved on, updating now…' : ' · the agent has moved on since; it will be updated') : '')));

    if (b.story) body.append(sec('Story', el('p', '', b.story)));
    else body.append(sec('About', el('p', '', b.about || b.project || s.lastText || '—')));
    if (p.first) body.append(sec('Started with', el('blockquote', '', p.first)));
    if (b.done?.length) { const ul = el('ul', 'done'); for (const d of b.done) ul.append(el('li', '', d)); body.append(sec('Done so far', ul)); }
    if (!b.story) body.append(sec('Now', el('p', '', b.task || s.lastText || '—'), ...(b.state ? [el('p', 'mut', b.state)] : [])));
    body.append(sec('Next', nextBox(s.id, { why: true })));
    if (b.chat) body.append(sec('Last conversation', el('p', 'mut', b.chat)));
    const go = el('div', 'dlinks'), chat = el('button', 'btn secondary', 'Open agent page');
    chat.onclick = () => { hide(); location.hash = '#/a/' + s.id; };
    go.append(chat);
    if (s.terminal) { const t = el('button', 'btn ghost', 'Open terminal'); t.onclick = () => window.open(consoleUrl(s.terminal), '_blank'); go.append(t); }
    body.append(go);
    e.append(body);
    return e;
  }

  // The top card is patched in place (morph) so its scroll position and anything typed survive live updates.
  function draw() {
    const S = new Map(sessions().map((s) => [s.id, s]));
    const top = S.get(order[0]), next = S.get(order[1]);
    count.textContent = order.length ? `${order.length} with news` : '';
    const nw = el('div', 'dwrap');
    if (!top) {
      const done = el('div', 'dempty');
      done.append(el('div', 'big', '🎉'), el('p', '', 'All caught up. Agents come back here when they have something new.'));
      nw.append(done);
    } else {
      if (next && next !== top) nw.append(card(next, true));
      nw.append(card(top));
    }
    const cur = stack.firstChild;
    if (cur && cur.querySelector('.dcard:not(.behind)')?.dataset.id === top?.id && nw.childElementCount === cur.childElementCount) morph(cur, nw);
    else { stack.replaceChildren(nw); }
    document.getElementById('deck-acts').hidden = !top;
  }

  // Right: out until there is news. Left: keep, to the back of the deck.
  function decide(dir) {
    const id = order[0]; if (!id) return;
    const s = sessions().find((x) => x.id === id);
    const c = stack.querySelector('.dcard:not(.behind)');
    if (dir > 0 && s) { seen[id] = { k: stamp(s), st: kind(s) }; save(seen); order.shift(); }
    else order.push(order.shift());
    if (c) { c.style.transition = 'transform .25s ease-out, opacity .25s'; c.style.transform = `translateX(${dir * 140}%) rotate(${dir * 18}deg)`; c.style.opacity = '0'; }
    setTimeout(() => { stack.replaceChildren(); draw(); window.deckUpdate(); }, c ? 220 : 0);
  }
  document.getElementById('deck-keep').onclick = () => decide(-1);
  document.getElementById('deck-out').onclick = () => decide(1);
  document.addEventListener('keydown', (e) => {
    if (!open || /INPUT|TEXTAREA/.test(document.activeElement?.tagName)) return;
    if (e.key === 'ArrowRight') decide(1); else if (e.key === 'ArrowLeft') decide(-1); else if (e.key === 'Escape') hide();
  });

  // Dragging sideways moves the card; vertical movement is left to the browser so the card scrolls.
  let drag = null;
  stack.addEventListener('pointerdown', (e) => {
    const c = e.target.closest('.dcard:not(.behind)');
    if (!c || e.target.closest('button,input,textarea,a,select')) return;
    drag = { c, x: e.clientX, y: e.clientY, dx: 0, on: false, id: e.pointerId };
  });
  stack.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.on) { if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { drag = null; return; } if (Math.abs(dx) < 12) return; drag.on = true; drag.c.setPointerCapture(e.pointerId); drag.c.style.transition = 'none'; }
    drag.dx = dx;
    drag.c.style.transform = `translateX(${dx}px) rotate(${dx / 20}deg)`;
    drag.c.dataset.hint = dx > 40 ? 'out' : dx < -40 ? 'keep' : '';
  });
  const end = () => {
    if (!drag) return;
    const { c, dx, on } = drag; drag = null;
    if (!on) return;
    c.dataset.hint = '';
    if (Math.abs(dx) > Math.min(120, window.innerWidth / 4)) decide(Math.sign(dx));
    else { c.style.transition = 'transform .2s'; c.style.transform = ''; }
  };
  stack.addEventListener('pointerup', end);
  stack.addEventListener('pointercancel', end);
})();
