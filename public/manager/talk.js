// "Talk to your agents": a mic button opens a sheet with one shared conversation. The person dictates
// (Wispr Flow / OS dictation types into the focused box), sends, and hears the answer; the box is cleared
// and focused again at once so they can keep talking. The conversation lives on the server (snapshot.talk);
// every new manager/agent turn is read aloud once, with the server's voice when it has one.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const fab = $('talk-fab'), root = $('talk'), log = $('talk-log'), form = $('talk-form'), input = $('talk-in'), stopBtn = $('talk-stop'), muteBtn = $('talk-mute');
  const get = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

  let state = { turns: [], thinking: false, waiting: [] }, local = []; // local: sent, not yet in a snapshot
  let muted = get('talkMute') === '1', queue = [], speaking = false;

  // Turns already spoken, so a reconnect or reload never replays old answers. A first visit marks all as heard.
  const storedSpoken = get('talkSpoken');
  const spoken = new Set((() => { try { return JSON.parse(storedSpoken || '[]'); } catch { return []; } })());
  let first = true;
  const saveSpoken = () => put('talkSpoken', JSON.stringify([...spoken].slice(-60)));

  // ---- speech: a queue, so "Asking…" and the agent's later answer never talk over each other ----
  const vo = () => window.voiceOut;
  const next = async () => {
    if (speaking || muted || !queue.length || !vo()) return;
    const t = queue.shift(); speaking = true; drawStop();
    if (t.audio && await vo().play(t.audio)) return; // onVoiceState(false) at its end moves on
    if (window.speechSynthesis) vo().say(t.text); else { speaking = false; next(); }
  };
  window.onVoiceState = (on) => { if (!on && speaking) { speaking = false; drawStop(); next(); } else drawStop(); };
  const hush = () => { queue = []; speaking = false; vo()?.stop(); drawStop(); };
  const drawStop = () => { stopBtn.hidden = !(speaking || vo()?.playing()); };
  const drawMute = () => { muteBtn.textContent = muted ? '🔇' : '🔊'; muteBtn.setAttribute('aria-pressed', String(muted)); muteBtn.title = muted ? 'Answers are not read aloud (tap to unmute)' : 'Answers are read aloud (tap to mute)'; };

  // now: the server's clock (snapshot.talk.now), so the replay window does not depend on this device's clock.
  function hear(turns, now) {
    const fresh = turns.filter((t) => t.who !== 'you' && t.id && !spoken.has(t.id));
    if (first) { first = false; if (!storedSpoken) { for (const t of fresh) spoken.add(t.id); saveSpoken(); return; } }
    if (!fresh.length) return;
    for (const t of fresh) { spoken.add(t.id); if (!muted && now - (t.at || 0) < 120_000) queue.push(t); }
    saveSpoken(); next();
  }

  // ---- the conversation ----
  const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  function draw(forceScroll) {
    const stick = forceScroll || atBottom();
    const rows = state.turns.map((t) => {
      const m = el('div', 'm ' + (t.who === 'you' ? 'you' : t.who === 'agent' ? 'agent' : 'manager'));
      if (t.who !== 'you') m.append(el('span', 'tw', t.who === 'agent' ? (t.agent || 'Agent') : 'Manager'));
      m.append(document.createTextNode(t.text));
      return m;
    });
    for (const t of local) rows.push(el('div', 'm you pending', t.text));
    for (const w of state.waiting || []) {
      const r = el('div', 'm tnote'); r.append(el('i', 'spin'), el('span', '', w.state === 'asked' ? `Asked ${w.agent}, waiting for its answer…` : `${w.agent} is busy; I'll ask it when it's free…`)); rows.push(r);
    }
    if (state.thinking || local.length) { const r = el('div', 'm manager tthink'); r.append(el('i', 'spin'), el('span', '', 'Thinking…')); rows.push(r); }
    if (!rows.length) rows.push(el('p', 'tempty', 'Ask what any agent is doing, what needs you, or tell one what to do. Answers are read aloud.'));
    log.replaceChildren(...rows);
    if (stick) log.scrollTop = log.scrollHeight;
  }

  window.talkUpdate = (t) => {
    if (!t) return;
    state = { turns: t.turns || [], thinking: !!t.thinking, waiting: t.waiting || [] };
    // a sent message shows as pending until the server's copy arrives
    local = local.filter((l) => !state.turns.some((x) => x.who === 'you' && x.text === l.text && x.at >= l.at - 5000));
    hear(state.turns, Number(t.now) || Date.now());
    if (!root.hidden) draw();
  };

  // ---- open / close / send ----
  const isOpen = () => !root.hidden;
  function open() {
    if (document.body.classList.contains('deck-open')) return;
    root.hidden = false; document.body.classList.add('talk-open');
    input.focus(); // inside the tap, so the phone shows its keyboard (and dictation) at once
    draw(true);
  }
  function close() { root.hidden = true; document.body.classList.remove('talk-open'); input.blur(); fab.focus({ preventScroll: true }); }

  async function send() {
    const text = input.value.trim();
    if (!text) { input.focus(); return; }
    hush(); vo()?.prime(); // unlock audio inside the tap, so the answer can play
    input.value = ''; input.focus();
    const l = { text, at: Date.now() }; local.push(l); draw(true);
    let j = {};
    try {
      const r = await fetch('api/act', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'talk', text }) });
      j = await r.json().catch(() => ({})); if (!r.ok) j.ok = false;
    } catch { j = { ok: false, error: 'server unreachable' }; }
    if (j.ok === false) {
      local = local.filter((x) => x !== l);
      if (!input.value) input.value = text; // nothing lost
      const e = el('div', 'm tnote bad', 'Could not send: ' + (j.error || 'failed')); draw(); log.append(e); log.scrollTop = log.scrollHeight;
    }
  }

  fab.onclick = open;
  $('talk-close').onclick = close;
  root.addEventListener('click', (e) => { if (e.target === root) close(); });
  form.onsubmit = (e) => { e.preventDefault(); send(); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
  root.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } });
  stopBtn.onclick = () => { hush(); input.focus(); };
  muteBtn.onclick = () => { muted = !muted; put('talkMute', muted ? '1' : '0'); if (muted) hush(); drawMute(); input.focus(); };
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || isOpen() || e.metaKey || e.ctrlKey || e.altKey) return;
    const a = document.activeElement;
    if (a && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable)) return;
    if (document.querySelector('dialog[open]')) return;
    e.preventDefault(); open();
  });
  drawMute(); drawStop();
})();
