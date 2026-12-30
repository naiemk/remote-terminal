// The dashboard: its own listener on 127.0.0.1 (so `tailscale serve` can publish it), speaking
// AG-UI style server-sent events. Same host/origin checks as the main server.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createVoice } from './voice.js';
import { createTts, ensure as ensureVoice, setVoice, status as voiceStatus } from './tts.js';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

export function createManagerServer({ manager, agents, killTerminal, guide, dir, port, checkRequest, sendTo, readBody, reload, about, ended = { list: () => [], restart: () => ({ ok: false, error: 'unavailable' }), dismiss: () => false } }) {
  const clients = new Set();
  const tts = createTts();
  const voice = createVoice({ manager, agents, emit: () => broadcast(), clip: (t) => tts.clip(t) });
  // A server started before ended.js tracked only our own terminals still runs the copy it loaded at startup
  // (ended.js is not hot-reloaded), which lists every terminated session. Until that server restarts, run the
  // current ended.js here, beside this file (so it uses this load's fleet.js), keeping its list in
  // recovery.json: the list is right without closing any terminal. A newer server passes ended.owned.
  let recovery = ended, recTimer = null, closed = false;
  if (!ended.owned && agents.terminals && guide) {
    try {
      const here = path.dirname(fileURLToPath(import.meta.url)), copy = path.join(here, 'ended.js');
      fs.copyFileSync(path.join(here, '..', '..', 'ended.js'), copy);
      import(pathToFileURL(copy).href).then(({ createEnded }) => {
        if (closed) return;
        const own = createEnded(path.join(path.dirname(guide), 'recovery.json'), { terminals: agents.terminals, onChange: () => broadcast() });
        recovery = {
          list: own.list,
          restart: (sid) => { const r = ended.restart(sid); if (r?.ok) own.dismiss(sid); return r; },
          dismiss: (sid) => { const a = own.dismiss(sid); ended.dismiss(sid); return a; },
        };
        own.scan().catch(() => {});
        recTimer = setInterval(() => own.scan().catch(() => {}), 10_000); recTimer.unref?.();
        broadcast();
      }).catch((e) => console.error(`Manager: recovery list: ${e.message}`));
    } catch (e) { console.error(`Manager: recovery list: ${e.message}`); }
  }
  const ev = (res, e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
  const view = () => ({ running: manager.isRunning(), fleet: manager.fleet(), summary: manager.state.summary, ui: manager.state.ui, error: manager.state.error, runs: manager.state.usage.runs, busy: manager.state.busy, log: manager.state.log, agents: agents.view(), voice: voiceStatus(), ended: recovery.list(), talk: voice.talkView() });

  const broadcast = () => { const s = view(); for (const r of clients) ev(r, { type: 'STATE_SNAPSHOT', snapshot: s }); };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const post = req.method === 'POST';
    const refused = checkRequest(req, post);
    if (refused) { res.writeHead(403); return res.end(refused); }

    if (url.pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      ev(res, { type: 'RUN_STARTED', threadId: crypto.randomUUID(), runId: crypto.randomUUID() });
      ev(res, { type: 'STATE_SNAPSHOT', snapshot: view() });
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      req.on('close', () => { clients.delete(res); clearInterval(ping); });
      return;
    }
    if (url.pathname === '/api/about') {
      let a; try { a = await about(); } catch (e) { a = { error: e.message }; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(a));
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/tts/')) return tts.serve(req, res, path.basename(url.pathname));
    if (post && url.pathname === '/api/act') {
      let b = {}; try { b = JSON.parse(await readBody(req)); } catch {}
      const t = String(b.args?.terminal || '');
      const text = String(b.text || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 2000);
      let result = { ok: true };
      if ((b.action === 'ask_agent' || b.action === 'answer') && text) {
        result = sendTo(t, text);
        const name = manager.fleet().sessions.find((x) => x.terminal === t)?.name || t;
        manager.note(result.ok ? 'sent' : 'manager', result.ok ? `To ${name}: ${text}` : `Could not reach ${name}: ${result.error}`);
        manager.poll();
      }
      else if (b.action === 'reload') { setTimeout(() => reload().catch((e) => console.error(`Manager reload failed: ${e.message}`)), 50); }
      else if (b.action === 'agent_send') result = await agents.send(String(b.args?.id || ''), b.text, b.args?.expect ? String(b.args.expect) : '');
      else if (b.action === 'continue_all' || b.action === 'tell_all') {
        // Only idle agents inside our terminals: typing into a busy or waiting one would mangle its prompt.
        const idle = manager.fleet().sessions.filter((x) => x.terminal && x.status === 'idle').map((x) => x.id);
        const jobs = b.action === 'tell_all' ? (text ? idle.map((id) => [id, text]) : []) : agents.nextMoves(idle);
        await Promise.all(jobs.map(([id, p]) => agents.send(id, p)));
        result = { ok: true, sent: jobs.length, skipped: manager.fleet().sessions.length - jobs.length };
      }
      else if (b.action === 'voice_set') {
        if (!setVoice(String(b.args?.name || ''))) result = { ok: false, error: 'unknown voice' };
        else { result.audio = await tts.clip('Hello, this is how I sound.'); broadcast(); }
      }
      else if (b.action === 'voice_install') { ensureVoice((m) => console.log(m)); }
      else if (b.action === 'talk') result = voice.talk(b.text);
      else if (b.action === 'voice') { result = await voice.speak(b.args?.since); if (result.ok) result.audio = await tts.clip(result.text); }
      else if (b.action === 'restart_session') { result = recovery.restart(String(b.args?.sid || '')); manager.poll(); }
      else if (b.action === 'dismiss_session') result = recovery.dismiss(String(b.args?.sid || '')) ? { ok: true } : { ok: false, error: 'no such ended session' };
      else if (b.action === 'agent_open') agents.open(String(b.args?.id || ''));
      else if (b.action === 'kill') result = killTerminal(t) ? { ok: true } : { ok: false, error: 'not a terminal of this server' };
      else if (b.action === 'inform_agents') {
        // Only idle agents inside our terminals: typing into a busy or waiting one would mangle its prompt.
        const idle = manager.fleet().sessions.filter((s) => s.terminal && s.status === 'idle');
        for (const s of idle) sendTo(s.terminal, `FYI: Remote Terminal can list web consoles you host and lets a manager agent reach you. Read ${guide} for how. No reply needed.`);
        result = { ok: true, told: idle.length };
      } else if (b.action === 'refresh') manager.poll();
      else if (b.action === 'message' && text) manager.message(text);
      else if (b.action === 'start') manager.start();
      else if (b.action === 'stop') manager.stop();
      else if (b.action !== 'open_console') result = { ok: false, error: 'unknown action' };
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(result));
    }
    if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.join(dir, rel);
    if (!file.startsWith(dir + path.sep) || !MIME[path.extname(file)] || !fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] });
    fs.createReadStream(file).pipe(res);
  });

  server.on('error', (e) => console.error(`Manager dashboard: ${e.code === 'EADDRINUSE' ? `port ${port} is in use` : e.message}`));
  return {
    broadcast,
    listen: () => new Promise((resolve) => { server.once('listening', resolve); server.once('error', resolve); server.listen(port, '127.0.0.1'); }),
    close: () => new Promise((resolve) => { closed = true; clearInterval(recTimer); voice.stop(); for (const r of clients) r.end(); clients.clear(); server.close(resolve); server.closeAllConnections?.(); }),
  };
}
