/* To the Skies! online server: serves the game files and runs 1v1 rooms over WebSocket.
   Start with:  npm install  then  npm start   (PORT env var, default 3000)
   Folder layout next to this file:
     To_the_Skies_3D.html  To_the_Skies_tutorial.html  lib/  assets/  textures/  sounds/           */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000, ROOT = __dirname;
const GAME_PAGE = 'To_the_Skies_3D.html';
const STATIC_DIRS = ['lib', 'assets', 'textures', 'sounds'];
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream', '.wasm': 'application/wasm', '.pdf': 'application/pdf',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg' };

/* ---------- static files ---------- */
const server = http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(req.url.split('?')[0]); } catch { res.writeHead(400); return res.end(); }
  if (p === '/') p = '/' + GAME_PAGE;
  const rel = path.normalize(p).replace(/^[\\/]+/, '');
  const top = rel.split(/[\\/]/)[0];
  const allowed = (!rel.includes(path.sep) && !rel.includes('/') && /\.(html|png|ico|pdf)$/i.test(rel)) || STATIC_DIRS.includes(top);
  const file = path.join(ROOT, rel);
  if (!allowed || !file.startsWith(ROOT + path.sep) || rel.includes('..')) { res.writeHead(404); return res.end('Not found'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    /* 'no-cache' = the browser may keep a copy but must check with the server each time;
       if the file has changed since (by date), it gets the new one, otherwise a quick 304 */
    const lm = st.mtime.toUTCString();
    if (req.headers['if-modified-since'] === lm) { res.writeHead(304, { 'Last-Modified': lm, 'Cache-Control': 'no-cache' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size,
      'Last-Modified': lm, 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
});

/* ---------- rooms ---------- */
const rooms = new Map();           // code -> room
const lobby = new Set();           // sockets on the start page
const other = s => (s === 'LW' ? 'RAF' : 'LW');
const CLAIM_AFTER = 60000;         // ms an opponent must be gone before the win can be claimed
const clean = (s, n) => String(s == null ? '' : s).replace(/[<>&"'`]/g, '').trim().slice(0, n);

function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c; do { c = Array.from({ length: 5 }, () => A[crypto.randomInt(A.length)]).join(''); } while (rooms.has(c));
  return c;
}
const send = (ws, m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
const names = r => ({ LW: r.players.LW?.name || null, RAF: r.players.RAF?.name || null });

function listGames() {
  return [...rooms.values()].filter(r => !r.priv && r.phase === 'wait' && [r.players.LW, r.players.RAF].some(p => p && p.ws))
    .map(r => { const s = r.players.LW ? 'LW' : 'RAF'; return { code: r.code, host: r.players[s].name, side: s, r: r.cfg.r, t: r.cfg.t }; });
}
function broadcastList() { const games = listGames(); lobby.forEach(ws => send(ws, { t: 'list', games })); }

function clock(r) {
  const rem = r.cfg.t && r.phase === 'battle' ? Math.max(0, r.deadline - Date.now()) : null;
  ['LW', 'RAF'].forEach(s => send(r.players[s]?.ws, { t: 'clock', turn: r.turn, rem }));
}
/* turn timer: when it runs out (plus a grace period) a connected client is asked to end the turn */
function arm(r) {
  clearTimeout(r.tm);
  if (r.phase !== 'battle' || !r.cfg.t) return;
  r.deadline = Date.now() + r.cfg.t * 1000;
  r.tm = setTimeout(() => forceEnd(r), r.cfg.t * 1000 + 2000);
}
function forceEnd(r) {
  if (r.phase !== 'battle' || Date.now() < r.deadline) return;
  ['LW', 'RAF'].forEach(s => send(r.players[s]?.ws, { t: 'forceEnd', seq: r.seq }));
  r.tm = setTimeout(() => forceEnd(r), 5000);
}
function finish(r, winner, why) {
  clearTimeout(r.tm); r.phase = 'over'; r.winner = winner; r.why = why;
  ['LW', 'RAF'].forEach(s => send(r.players[s]?.ws, { t: 'forfeit', winner, why }));
}

function joinedMsg(r, side) {
  const p = r.players[side], o = r.players[other(side)];
  const m = { t: 'joined', code: r.code, side, token: p.token, cfg: r.cfg, names: names(r), phase: r.phase, priv: r.priv,
    oppOnline: !!(o && o.ws), oppAway: o && !o.ws && o.away ? Date.now() - o.away : 0 };
  if (r.phase === 'deploy') m.deployed = !!p.deploy;
  if (r.phase === 'battle' || r.phase === 'over') { m.battle = r.battle; m.state = r.state; m.seq = r.seq; m.winner = r.winner; m.why = r.why; }
  return m;
}
function attach(ws, r, side) {
  lobby.delete(ws); ws.room = r; ws.side = side;
  const p = r.players[side]; if (p.ws && p.ws !== ws) { p.ws.room = null; send(p.ws, { t: 'kicked' }); }
  p.ws = ws; p.away = 0;
}

function onMessage(ws, m) {
  const r = ws.room, me = ws.side;
  switch (m.t) {
    case 'list': lobby.add(ws); send(ws, { t: 'list', games: listGames() }); break;

    case 'create': {
      if (r) return;
      const name = clean(m.name, 20) || 'Player';
      const rr = [0, 10, 15, 20].includes(+m.r) ? +m.r : 15, tt = [0, 60, 90, 120, 300].includes(+m.tm) ? +m.tm : 90;
      const side = m.side === 'LW' || m.side === 'RAF' ? m.side : (crypto.randomInt(2) ? 'LW' : 'RAF');
      const room = { code: newCode(), priv: !!m.priv, cfg: { r: rr, t: tt }, players: { LW: null, RAF: null }, phase: 'wait',
        seq: 0, state: null, battle: null, turn: 'LW', deadline: 0, tm: null, created: Date.now() };
      room.players[side] = { name, token: crypto.randomBytes(12).toString('hex'), ws: null, away: 0, deploy: null };
      rooms.set(room.code, room); attach(ws, room, side);
      send(ws, joinedMsg(room, side)); broadcastList(); break;
    }

    case 'join': {
      if (r) return;
      const room = rooms.get(clean(m.code, 8).toUpperCase());
      if (!room) return send(ws, { t: 'err', msg: 'No game with that code.' });
      if (room.phase !== 'wait') return send(ws, { t: 'err', msg: 'That game has already started.' });
      const side = room.players.LW ? 'RAF' : 'LW';
      let name = clean(m.name, 20) || 'Player';
      if (name === room.players[other(side)].name) name += ' (2)';
      room.players[side] = { name, token: crypto.randomBytes(12).toString('hex'), ws: null, away: 0, deploy: null };
      attach(ws, room, side); room.phase = 'deploy';
      send(ws, joinedMsg(room, side));
      send(room.players[other(side)].ws, { t: 'phase', phase: 'deploy', names: names(room) });
      broadcastList(); break;
    }

    case 'rejoin': {
      const room = rooms.get(clean(m.code, 8).toUpperCase());
      const side = room && ['LW', 'RAF'].find(s => room.players[s] && room.players[s].token === m.token);
      if (!side) return send(ws, { t: 'norejoin' });
      attach(ws, room, side); send(ws, joinedMsg(room, side));
      send(room.players[other(side)]?.ws, { t: 'opp', online: true });
      if (room.phase === 'battle') clock(room);
      broadcastList(); break;
    }

    case 'deploy': {
      if (!r || r.phase !== 'deploy' || r.players[me].deploy) return;
      const placed = Array.isArray(m.placed) ? m.placed.slice(0, 200).filter(u => u && u.side === me) : [];
      r.players[me].deploy = { placed, R: +m.R || 0 };
      if (r.players.LW.deploy && r.players.RAF.deploy) {
        r.battle = { LW: r.players.LW.deploy, RAF: r.players.RAF.deploy };
        r.phase = 'battle'; r.turn = 'LW'; r.seq = 0; r.state = null; arm(r);
        ['LW', 'RAF'].forEach(s => send(r.players[s].ws, { t: 'battle', battle: r.battle }));
        clock(r);
      } else send(ws, { t: 'waitdeploy' });
      break;
    }

    case 'state': {
      if (!r || r.phase !== 'battle' || !m.state) return;
      const okTurn = r.turn === me || (m.forced && r.cfg.t && Date.now() >= r.deadline);
      if (m.seq !== r.seq + 1 || !okTurn) return send(ws, { t: 'sync', seq: r.seq, state: r.state, battle: r.battle });
      r.seq = m.seq; r.state = m.state;
      send(r.players[other(me)]?.ws, { t: 'state', seq: r.seq, state: r.state });
      if (m.forced) send(ws, { t: 'ack', seq: r.seq });
      if (m.state.over) { clearTimeout(r.tm); r.phase = 'over'; r.winner = m.state.over; r.why = m.state.overWhy; break; }
      if (m.state.side !== r.turn) { r.turn = m.state.side; arm(r); clock(r); }
      break;
    }

    case 'resign':
      if (r && (r.phase === 'deploy' || r.phase === 'battle')) finish(r, other(me), 'resign');
      break;

    case 'claim': {
      if (!r || (r.phase !== 'deploy' && r.phase !== 'battle')) return;
      const o = r.players[other(me)];
      if (o && !o.ws && o.away && Date.now() - o.away >= CLAIM_AFTER) finish(r, me, 'left');
      else send(ws, { t: 'err', msg: 'You can claim the win once your opponent has been gone for a minute.' });
      break;
    }

    case 'leave':
      if (!r) return;
      ws.room = null; r.players[me].ws = null; r.players[me].away = Date.now();
      if (r.phase === 'wait') { rooms.delete(r.code); }
      else if (r.phase === 'deploy' || r.phase === 'battle') finish(r, other(me), 'resign');
      broadcastList(); break;
  }
}

const wss = new WebSocketServer({ server, maxPayload: 2 * 1024 * 1024 });
wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', d => { let m; try { m = JSON.parse(d); } catch { return; } if (m && typeof m.t === 'string') onMessage(ws, m); });
  ws.on('close', () => {
    lobby.delete(ws);
    const r = ws.room; if (!r) return;
    const p = r.players[ws.side]; if (p.ws !== ws) return;
    p.ws = null; p.away = Date.now();
    if (r.phase === 'wait') rooms.delete(r.code);
    else send(r.players[other(ws.side)]?.ws, { t: 'opp', online: false, away: 0 });
    broadcastList();
  });
});

/* keep connections alive and tidy up old rooms */
setInterval(() => {
  wss.clients.forEach(ws => { if (!ws.isAlive) return ws.terminate(); ws.isAlive = false; ws.ping(); });
  const now = Date.now();
  for (const r of rooms.values()) {
    const ps = [r.players.LW, r.players.RAF].filter(Boolean), gone = ps.every(p => !p.ws);
    const lastAway = Math.max(...ps.map(p => p.away || 0));
    if (gone && now - lastAway > (r.phase === 'over' ? 5 : 30) * 60000) { clearTimeout(r.tm); rooms.delete(r.code); }
  }
}, 30000);

server.listen(PORT, () => console.log('To the Skies! running on http://localhost:' + PORT));
