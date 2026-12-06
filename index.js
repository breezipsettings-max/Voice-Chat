const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json({ limit: '256kb' }));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 128 * 1024, path: '/relay' });

const MAX_ROOM = 64;
const STALE_MS = 15000;
const SWEEP_MS = 5000;
const LOG_MAX = 300;

// ---------- event log ----------
const events = [];
let connSeq = 0;

function logEvent(kind, data) {
  const e = { at: new Date().toISOString(), kind, ...data };
  events.push(e);
  if (events.length > LOG_MAX) events.shift();
  console.log(`[${e.at}] ${kind} ${JSON.stringify(data)}`);
}

function ipOf(req) {
  const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}

// room -> Map<userId, { ws, state, seen }>
const rooms = new Map();

function getRoom(id) {
  let r = rooms.get(id);
  if (!r) {
    r = new Map();
    rooms.set(id, r);
    logEvent('ROOM_OPEN', { room: id });
  }
  return r;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(room, obj, skipId) {
  const r = rooms.get(room);
  if (!r) return;
  const data = JSON.stringify(obj);
  for (const [uid, e] of r) {
    if (uid === skipId || !e.ws || e.ws.readyState !== 1) continue;
    e.ws.send(data);
  }
}

function roster(room, skipId) {
  const r = rooms.get(room);
  if (!r) return [];
  const now = Date.now();
  const out = [];
  for (const [uid, e] of r) {
    if (uid === skipId) continue;
    if (now - e.seen > STALE_MS) continue;
    out.push(e.state);
  }
  return out;
}

function upsert(room, userId, state) {
  const r = getRoom(room);
  if (!r.has(userId) && r.size >= MAX_ROOM) return false;
  const existing = r.get(userId);
  r.set(userId, {
    ws: existing ? existing.ws : null,
    state,
    seen: Date.now()
  });
  return true;
}

// ---------- status page ----------
app.get('/', (req, res) => {
  const rows = [];
  for (const [id, r] of rooms) {
    const live = [...r.values()].filter(e => Date.now() - e.seen < STALE_MS).length;
    if (live) rows.push(`<li>${id.slice(0, 12)}… <b>${live}</b> node(s)</li>`);
  }
  const tail = events.slice(-40).reverse().map(e =>
    `<li style="color:#777">${e.at.slice(11, 19)} <b style="color:#0f0">${e.kind}</b> ${e.room ? 'room=' + String(e.room).slice(0, 10) + '… ' : ''}${e.uid ? 'uid=' + e.uid + ' ' : ''}${e.ip ? e.ip : ''}</li>`
  ).join('');

  res.send(`<body style="background:#0a0a0a;color:#0f0;font-family:'Courier New',monospace;padding:40px">
    <div style="border:2px solid #0f0;padding:20px;box-shadow:0 0 15px #0f0">
      <h1>BREEZIP GLOBAL VOICE ENGINE</h1>
      <p>ROOMS: ${rooms.size} | SOCKETS: ${wss.clients.size} | <a style="color:#0f0" href="/log">/log</a></p>
      <ul style="list-style:none;padding:0">${rows.join('') || '<li style="color:#555">no active nodes</li>'}</ul>
      <h2 style="font-size:14px;border-top:1px solid #0f0;padding-top:12px">EVENT LOG</h2>
      <ul style="list-style:none;padding:0;font-size:12px">${tail || '<li style="color:#555">no events</li>'}</ul>
    </div></body>`);
});

app.get('/log', (req, res) => {
  res.json(events);
});

// ---------- HTTP polling fallback ----------
app.post('/relay', (req, res) => {
  const { room, userId, name, state } = req.body || {};
  if (!room || !userId) return res.status(400).json({ error: 'room+userId required' });

  const entry = Object.assign({}, state, { userId: String(userId), name: name || 'Player' });
  if (!upsert(room, String(userId), entry)) {
    logEvent('ROOM_FULL_HTTP', { room: String(room), uid: String(userId), ip: ipOf(req) });
    return res.status(503).json({ error: 'room full' });
  }
  logEvent('HTTP_POLL', { room: String(room), uid: String(userId), name: name || 'Player', ip: ipOf(req) });
  res.json({ peers: roster(room, String(userId)) });
});

// ---------- websocket ----------
wss.on('connection', (ws, req) => {
  const connId = ++connSeq;
  ws.isAlive = true;
  ws.room = null;
  ws.uid = null;
  ws.connId = connId;
  ws.ip = ipOf(req);

  logEvent('WS_OPEN', { connId, ip: ws.ip, sockets: wss.clients.size });

  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', (err) => logEvent('WS_ERROR', { connId, ip: ws.ip, message: err.message }));

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || !msg.Type) return;

    if (msg.Type === 'Ping') {
      if (!ws.room || !ws.uid) return;
      const p = rooms.get(ws.room);
      const pe = p && p.get(ws.uid);
      if (pe) pe.seen = Date.now();
      return;
    }

    if (msg.Type === 'Hello') {
      const room = String(msg.JobId || 'global');
      const uid = String(msg.UserId || '');
      if (!uid) return;

      const r = getRoom(room);
      const existing = r.get(uid);
      const state = existing ? existing.state : {
        userId: uid,
        name: msg.PlayerName || 'Player',
        muted: true,
        speaking: false,
        dead: false,
        team: [45, 45, 45]
      };
      state.name = msg.PlayerName || state.name || 'Player';

      if (!upsert(room, uid, state)) {
        logEvent('ROOM_FULL', { connId, ip: ws.ip, room, uid, name: state.name });
        send(ws, { Type: 'Error', Reason: 'full' });
        try { ws.close(); } catch {}
        return;
      }

      const prev = r.get(uid);
      if (prev && prev.ws && prev.ws !== ws) {
        logEvent('WS_REPLACE', { connId, ip: ws.ip, room, uid });
        try { prev.ws.close(); } catch {}
      }
      r.get(uid).ws = ws;
      ws.room = room;
      ws.uid = uid;

      logEvent('HELLO', { connId, ip: ws.ip, room, uid, name: state.name, size: r.size });

      send(ws, { Type: 'Roster', Peers: roster(room, uid) });
      broadcast(room, { Type: 'Join', Peer: state }, uid);
      return;
    }

    if (!ws.room || !ws.uid) return;
    const r = rooms.get(ws.room);
    if (!r) return;

    let e = r.get(ws.uid);
    if (!e) {
      if (!upsert(ws.room, ws.uid, {
        userId: ws.uid,
        name: 'Player',
        muted: true,
        speaking: false,
        dead: false,
        team: [45, 45, 45]
      })) return;
      e = r.get(ws.uid);
      e.ws = ws;
      send(ws, { Type: 'Roster', Peers: roster(ws.room, ws.uid) });
      broadcast(ws.room, { Type: 'Join', Peer: e.state }, ws.uid);
    }
    e.seen = Date.now();

    if (msg.Type === 'State') {
      Object.assign(e.state, msg.State || {});
      broadcast(ws.room, { Type: 'State', Peer: e.state }, ws.uid);
    } else if (msg.Type === 'Leave') {
      r.delete(ws.uid);
      logEvent('LEAVE', { connId, room: ws.room, uid: ws.uid });
      broadcast(ws.room, { Type: 'Leave', UserId: ws.uid });
      ws.uid = null;
    }
  });

  ws.on('close', (code) => {
    logEvent('WS_CLOSE', { connId, ip: ws.ip, room: ws.room, uid: ws.uid, code });
    if (!ws.room || !ws.uid) return;
    const r = rooms.get(ws.room);
    if (r && r.get(ws.uid) && r.get(ws.uid).ws === ws) {
      r.delete(ws.uid);
      broadcast(ws.room, { Type: 'Leave', UserId: ws.uid });
      if (!r.size) rooms.delete(ws.room);
    }
  });
});

// ---------- sweep + heartbeat ----------
setInterval(() => {
  const now = Date.now();
  for (const [id, r] of rooms) {
    for (const [uid, e] of r) {
      if (now - e.seen > STALE_MS) {
        logEvent('STALE_DROP', { room: id, uid, silent: now - e.seen });
        r.delete(uid);
        broadcast(id, { Type: 'Leave', UserId: uid });
      }
    }
    if (!r.size) rooms.delete(id);
  }
}, SWEEP_MS);

setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      logEvent('WS_TIMEOUT', { connId: ws.connId, ip: ws.ip });
      return ws.terminate();
    }
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

const PORT = process.env.PORT || 10000;
server.listen(PORT, '0.0.0.0', () => console.log('relay up on ' + PORT));
