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

const LEVEL_LOG_MS = 1000;
const POLL_LOG_MS = 5000;

const DB_FLOOR = -60;
const DB_CEIL = -18;

// ---------- event log ----------
const events = [];
let connSeq = 0;

function logEvent(kind, data) {
  const e = { at: new Date().toISOString(), kind, ...data };
  events.push(e);
  if (events.length > LOG_MAX) events.shift();
  console.log(`[${e.at}] ${kind} ${JSON.stringify(data)}`);
}

function bar(level) {
  const n = Math.max(0, Math.min(10, Math.round((level || 0) * 10)));
  return '█'.repeat(n).padEnd(10, '░');
}

function approxDb(level) {
  return Math.round(DB_FLOOR + Math.max(0, Math.min(1, level || 0)) * (DB_CEIL - DB_FLOOR));
}

function ipOf(req) {
  const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}

// room -> Map<userId, { ws, state, seen, talkingSince, talkTotalMs, lastLevelLog, pollLogAt }>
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
  const prev = r.get(userId);
  r.set(userId, {
    ws: prev ? prev.ws : null,
    state,
    seen: Date.now(),
    talkingSince: prev ? prev.talkingSince : null,
    talkTotalMs: prev ? prev.talkTotalMs : 0,
    lastLevelLog: 0,
    pollLogAt: 0
  });
  return true;
}

// ---------- voice telemetry ----------
function noteVoice(entry, ctx) {
  const now = Date.now();
  const lvl = Math.max(0, Math.min(1, typeof entry.state.level === 'number' ? entry.state.level : 0));
  const talking = entry.state.speaking === true
    && entry.state.muted !== true
    && entry.state.canTalk !== false;

  if (talking && !entry.talkingSince) {
    entry.talkingSince = now;
    logEvent('VOICE_START', { ...ctx, level: +lvl.toFixed(2) });
  } else if (!talking && entry.talkingSince) {
    const durationMs = now - entry.talkingSince;
    entry.talkTotalMs += durationMs;
    entry.talkingSince = null;
    logEvent('VOICE_STOP', { ...ctx, durationMs });
  }

  if (talking && now - entry.lastLevelLog >= LEVEL_LOG_MS) {
    entry.lastLevelLog = now;
    logEvent('VOICE_LEVEL', {
      ...ctx,
      level: +lvl.toFixed(2),
      db: approxDb(lvl),
      bar: bar(lvl)
    });
  }
}

function noteMute(entry, ctx) {
  const isMuted = entry.state.muted !== false;
  if (entry.wasMuted === isMuted) return;
  entry.wasMuted = isMuted;
  logEvent(isMuted ? 'VOICE_MUTE' : 'VOICE_UNMUTE', ctx);
}

// ---------- status page ----------
app.get('/', (req, res) => {
  const rows = [];
  const voice = [];

  for (const [id, r] of rooms) {
    const live = [...r.values()].filter(e => Date.now() - e.seen < STALE_MS);
    if (!live.length) continue;
    rows.push(`<li>${id.slice(0, 12)}… <b>${live.length}</b> node(s)</li>`);

    for (const [uid, e] of r) {
      if (Date.now() - e.seen > STALE_MS) continue;
      const talking = !!e.talkingSince;
      const lvl = typeof e.state.level === 'number' ? e.state.level : 0;
      const muted = e.state.muted !== false;
      const tag = muted ? 'MUTE' : (talking ? 'LIVE' : 'idle');
      voice.push(
        `<li style="color:${talking ? '#0f0' : '#666'}">` +
        `${tag} <b>${e.state.name || 'Player'}</b> [${uid}] ` +
        `<span style="color:#0f0">${bar(talking ? lvl : 0)}</span> ` +
        `${talking ? approxDb(lvl) + ' dB' : ''} ` +
        `${e.talkingSince ? Math.round((Date.now() - e.talkingSince) / 1000) + 's' : ''}</li>`
      );
    }
  }

  const tail = events.slice(-40).reverse().map(e => {
    const who = `${e.room ? 'room=' + String(e.room).slice(0, 10) + '… ' : ''}${e.uid ? 'uid=' + e.uid + ' ' : ''}`;
    const extra = e.bar ? `${e.bar} ${e.db}dB` : (e.durationMs != null ? `${e.durationMs}ms` : (e.ip || ''));
    return `<li style="color:#777">${e.at.slice(11, 19)} <b style="color:#0f0">${e.kind}</b> ${who}${extra}</li>`;
  }).join('');

  res.send(`<body style="background:#0a0a0a;color:#0f0;font-family:'Courier New',monospace;padding:40px">
    <div style="border:2px solid #0f0;padding:20px;box-shadow:0 0 15px #0f0">
      <h1>BREEZIP GLOBAL VOICE ENGINE</h1>
      <p>ROOMS: ${rooms.size} | SOCKETS: ${wss.clients.size} | <a style="color:#0f0" href="/log">/log</a> | <a style="color:#0f0" href="/voice">/voice</a></p>
      <ul style="list-style:none;padding:0">${rows.join('') || '<li style="color:#555">no active nodes</li>'}</ul>
      <h2 style="font-size:14px;border-top:1px solid #0f0;padding-top:12px">MIC BUS</h2>
      <ul style="list-style:none;padding:0;font-size:12px">${voice.join('') || '<li style="color:#555">silence</li>'}</ul>
      <h2 style="font-size:14px;border-top:1px solid #0f0;padding-top:12px">EVENT LOG</h2>
      <ul style="list-style:none;padding:0;font-size:12px">${tail || '<li style="color:#555">no events</li>'}</ul>
    </div></body>`);
});

app.get('/log', (req, res) => {
  res.json(events);
});

app.get('/voice', (req, res) => {
  const now = Date.now();
  const out = [];
  for (const [room, r] of rooms) {
    for (const [uid, e] of r) {
      if (now - e.seen > STALE_MS) continue;
      const lvl = typeof e.state.level === 'number' ? e.state.level : 0;
      out.push({
        room,
        uid,
        name: e.state.name || 'Player',
        muted: e.state.muted !== false,
        canTalk: e.state.canTalk,
        level: +lvl.toFixed(3),
        db: approxDb(lvl),
        talking: !!e.talkingSince,
        talkingMs: e.talkingSince ? now - e.talkingSince : 0,
        totalTalkMs: e.talkTotalMs + (e.talkingSince ? now - e.talkingSince : 0),
        lastSeenMsAgo: now - e.seen
      });
    }
  }
  out.sort((a, b) => b.talkingMs - a.talkingMs);
  res.json({ at: new Date().toISOString(), count: out.length, users: out });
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

  const r = rooms.get(String(room));
  const e = r.get(String(userId));
  const ip = ipOf(req);
  const ctx = { room: String(room), uid: String(userId), name: name || 'Player', ip, via: 'http' };

  noteMute(e, ctx);
  noteVoice(e, ctx);

  const now = Date.now();
  if (now - e.pollLogAt >= POLL_LOG_MS) {
    e.pollLogAt = now;
    logEvent('HTTP_POLL', {
      ...ctx,
      mic: e.state.muted !== false ? 'muted' : (e.talkingSince ? 'live' : 'open'),
      level: +(e.state.level || 0).toFixed(2),
      bar: bar(e.state.level)
    });
  }

  res.json({ peers: roster(String(room), String(userId)) });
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
        level: 0,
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
      const entry = r.get(uid);
      entry.ws = ws;
      entry.wasMuted = entry.state.muted !== false;
      ws.room = room;
      ws.uid = uid;

      logEvent('HELLO', {
        connId,
        ip: ws.ip,
        room,
        uid,
        name: state.name,
        size: r.size,
        mic: entry.state.muted === false ? 'open' : 'muted'
      });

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
        level: 0,
        team: [45, 45, 45]
      })) return;
      e = r.get(ws.uid);
      e.ws = ws;
      send(ws, { Type: 'Roster', Peers: roster(ws.room, ws.uid) });
      broadcast(ws.room, { Type: 'Join', Peer: e.state }, ws.uid);
    }
    e.seen = Date.now();

    const ctx = { room: ws.room, uid: ws.uid, name: e.state.name, ip: ws.ip, via: 'ws' };

    if (msg.Type === 'State') {
      Object.assign(e.state, msg.State || {});
      if (typeof e.state.level === 'number' && isFinite(e.state.level)) {
        e.state.level = Math.max(0, Math.min(1, e.state.level));
      } else {
        e.state.level = 0;
      }

      noteMute(e, ctx);
      noteVoice(e, ctx);
      broadcast(ws.room, { Type: 'State', Peer: e.state }, ws.uid);
    } else if (msg.Type === 'Leave') {
      if (e.talkingSince) {
        e.talkTotalMs += Date.now() - e.talkingSince;
        e.talkingSince = null;
      }
      r.delete(ws.uid);
      logEvent('LEAVE', { ...ctx, totalTalkMs: e.talkTotalMs });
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
        logEvent('STALE_DROP', {
          room: id,
          uid,
          silent: now - e.seen,
          totalTalkMs: e.talkTotalMs + (e.talkingSince ? now - e.talkingSince : 0)
        });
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
