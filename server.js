const express = require('express');
const http = require('http');
const cors = require('cors');
const { Server } = require('socket.io');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

// Regole ufficiali multiplayer (autorità lato server)
const TARGET_KILLS = 3;         // kill per vincere il match
const RESPAWN_DELAY_MS = 2000;  // respawn dopo 2 secondi
const DEFAULT_HP = 100;
const MAX_HP = 2000;
const MAX_DAMAGE = 9999;

// Stato in memoria (account/classifica restano su Supabase)
// roomCode -> { code, mode, hostId, status, scores, targetKills, winnerTeam, players: Map, respawnTimers: Map }
const rooms = new Map();
// groupId -> { id, name, messages: [] }
const chatGroups = new Map();

function makeCode(len = 5) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function normCode(value) {
  return String(value ?? '').toUpperCase().trim().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

// '1v1_equal' (alias: '1v1', 'equal') | 'custom'
function normMode(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (/custom|team|liber/.test(s)) return 'custom';
  return '1v1_equal';
}

function normTeam(value, fallback = null) {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === 'b' || s === 'teamb' || s === 'team-b' || s === 'team_b' || s === '2' || s === 'red' || s === 'rossa') return 'B';
  if (s === 'a' || s === 'teama' || s === 'team-a' || s === 'team_a' || s === '1' || s === '0' || s === 'blue' || s === 'blu') return 'A';
  return fallback;
}

function cleanText(value, maxLen, fallback = '') {
  const s = String(value ?? '').trim();
  return (s || fallback).slice(0, maxLen);
}

function makePlayer(socket, payload, team) {
  const rawMax = Math.round(Number(payload.maxHp));
  const rawHp = Math.round(Number(payload.hp));
  let maxHp = (Number.isFinite(rawMax) && rawMax > 0) ? Math.min(MAX_HP, rawMax) : NaN;
  if (!Number.isFinite(maxHp)) {
    maxHp = (Number.isFinite(rawHp) && rawHp > 0) ? Math.min(MAX_HP, rawHp) : DEFAULT_HP;
  }
  return {
    id: socket.id,
    userId: cleanText(payload.userId, 64, socket.id),
    name: cleanText(payload.name, 18, 'Player'),
    team,
    char: cleanText(payload.char ?? payload.fighter, 32, 'default'),
    sword: cleanText(payload.sword ?? payload.blade, 32, 'default'),
    hp: maxHp,
    maxHp,
    ready: false
  };
}

function applyProfileUpdate(player, payload) {
  if (!payload || typeof payload !== 'object') return;
  if (typeof payload.name === 'string' && payload.name.trim()) {
    player.name = cleanText(payload.name, 18, player.name);
  }
  const char = payload.char ?? payload.fighter;
  if (typeof char === 'string' && char.trim()) player.char = cleanText(char, 32, player.char);
  const sword = payload.sword ?? payload.blade;
  if (typeof sword === 'string' && sword.trim()) player.sword = cleanText(sword, 32, player.sword);
}

function serializePlayer(player, room) {
  return {
    id: player.id,
    userId: player.userId,
    name: player.name,
    team: player.team,
    char: player.char,
    sword: player.sword,
    fighter: player.char,
    blade: player.sword,
    hp: player.hp,
    maxHp: player.maxHp,
    ready: player.ready,
    host: player.id === room.hostId
  };
}

function serializeRoom(room) {
  return {
    code: room.code,
    mode: room.mode,
    hostId: room.hostId,
    status: room.status, // 'lobby' | 'playing' | 'finished'
    scores: { A: room.scores.A, B: room.scores.B },
    targetKills: room.targetKills,
    winnerTeam: room.winnerTeam,
    players: Array.from(room.players.values()).map(p => serializePlayer(p, room))
  };
}

function teamCount(room, team) {
  let n = 0;
  for (const p of room.players.values()) {
    if (p.team === team) n++;
  }
  return n;
}

// Trova la stanza tramite code/roomCode (se presente) oppure tramite appartenenza del socket
function findRoom(socket, payload = {}) {
  const code = normCode(payload && (payload.code ?? payload.roomCode));
  if (code) {
    const room = rooms.get(code);
    return (room && room.players.has(socket.id)) ? room : null;
  }
  for (const room of rooms.values()) {
    if (room.players.has(socket.id)) return room;
  }
  return null;
}

function sendError(socket, cb, message) {
  if (typeof cb === 'function') cb({ ok: false, error: message });
  else socket.emit('room:chat', { system: true, text: message, timestamp: Date.now() });
}

function clearRespawn(room, playerId) {
  const timer = room.respawnTimers.get(playerId);
  if (timer) {
    clearTimeout(timer);
    room.respawnTimers.delete(playerId);
  }
}

function clearAllRespawns(room) {
  for (const timer of room.respawnTimers.values()) clearTimeout(timer);
  room.respawnTimers.clear();
}

// Rimuove il socket da tutte le stanze in cui si trova (cambio stanza, create/join, disconnect)
function removeSocketFromRooms(socket) {
  for (const [code, room] of Array.from(rooms.entries())) {
    if (!room.players.has(socket.id)) continue;

    clearRespawn(room, socket.id);
    room.players.delete(socket.id);
    socket.leave(`room:${code}`);

    if (room.players.size === 0) {
      clearAllRespawns(room);
      rooms.delete(code);
      continue;
    }

    if (room.hostId === socket.id) {
      room.hostId = room.players.keys().next().value;
    }

    io.to(`room:${code}`).emit('room:update', serializeRoom(room));
  }
}

function resetMatchState(room) {
  clearAllRespawns(room);
  room.scores = { A: 0, B: 0 };
  room.winnerTeam = null;
  for (const player of room.players.values()) {
    player.hp = player.maxHp;
  }
}

// Controllo kill lato server: punteggio, fine match o respawn
function handleKill(room, attacker, victim) {
  const team = attacker.team;
  room.scores[team] = (Number(room.scores[team]) || 0) + 1;

  io.to(`room:${room.code}`).emit('game:kill', {
    killerId: attacker.id,
    victimId: victim.id,
    scores: { A: room.scores.A, B: room.scores.B }
  });

  if (room.scores[team] >= room.targetKills) {
    room.status = 'finished';
    room.winnerTeam = team;
    clearAllRespawns(room);
    io.to(`room:${room.code}`).emit('game:end', {
      winnerTeam: team,
      scores: { A: room.scores.A, B: room.scores.B }
    });
    return;
  }

  clearRespawn(room, victim.id);
  const timer = setTimeout(() => {
    room.respawnTimers.delete(victim.id);
    if (!rooms.has(room.code) || room.status !== 'playing') return;
    const player = room.players.get(victim.id);
    if (!player || player.hp > 0) return;
    player.hp = player.maxHp;
    io.to(`room:${room.code}`).emit('game:respawn', {
      playerId: player.id,
      hp: player.maxHp
    });
  }, RESPAWN_DELAY_MS);
  room.respawnTimers.set(victim.id, timer);
}

// Endpoint di controllo per Render
app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'maskedgurnoor-server',
    rooms: rooms.size,
    chatGroups: chatGroups.size
  });
});

io.on('connection', (socket) => {
  console.log('Connesso:', socket.id);

  // --- STANZE (1v1_equal: 1 per team, max 2 | custom: N vs M) ---
  socket.on('room:create', (payload = {}, cb) => {
    if (typeof payload === 'function') { cb = payload; payload = {}; }
    if (!payload || typeof payload !== 'object') payload = {};

    removeSocketFromRooms(socket);

    let code = makeCode();
    while (rooms.has(code)) code = makeCode();

    const mode = normMode(payload.mode);
    const player = makePlayer(socket, payload, 'A');

    const room = {
      code,
      mode,
      hostId: socket.id,
      status: 'lobby', // 'lobby' | 'playing' | 'finished'
      scores: { A: 0, B: 0 },
      targetKills: TARGET_KILLS,
      winnerTeam: null,
      players: new Map([[socket.id, player]]),
      respawnTimers: new Map()
    };

    rooms.set(code, room);
    socket.join(`room:${code}`);

    const data = serializeRoom(room);
    if (typeof cb === 'function') cb({ ok: true, room: data });
    io.to(`room:${code}`).emit('room:update', data);
  });

  socket.on('room:join', (payload = {}, cb) => {
    if (typeof payload === 'function') { cb = payload; payload = {}; }
    if (!payload || typeof payload !== 'object') payload = {};

    const code = normCode(payload.code ?? payload.roomCode);
    const room = rooms.get(code);
    if (!room) {
      if (typeof cb === 'function') cb({ ok: false, error: 'Stanza non trovata' });
      return;
    }

    // Già dentro la stanza (stesso socket): restituisce lo stato corrente
    if (room.players.has(socket.id)) {
      const data = serializeRoom(room);
      if (typeof cb === 'function') cb({ ok: true, room: data });
      return;
    }

    if (room.status !== 'lobby') {
      if (typeof cb === 'function') cb({ ok: false, error: 'Partita già in corso' });
      return;
    }

    const requested = normTeam(payload.team, null);
    let team;

    if (room.mode === '1v1_equal') {
      // Massimo 1 giocatore per team, massimo 2 giocatori in stanza
      if (room.players.size >= 2) {
        if (typeof cb === 'function') cb({ ok: false, error: 'Stanza piena: 1v1 Equal accetta 1 giocatore per team' });
        return;
      }
      if (requested) {
        if (teamCount(room, requested) >= 1) {
          if (typeof cb === 'function') cb({ ok: false, error: `Team ${requested} già occupato in 1v1 Equal` });
          return;
        }
        team = requested;
      } else {
        team = teamCount(room, 'A') <= teamCount(room, 'B') ? 'A' : 'B';
      }
    } else {
      // Custom: nessun limite, ognuno sceglie liberamente A o B
      team = requested || (teamCount(room, 'A') <= teamCount(room, 'B') ? 'A' : 'B');
    }

    removeSocketFromRooms(socket);

    const player = makePlayer(socket, payload, team);
    room.players.set(socket.id, player);
    socket.join(`room:${room.code}`);

    const data = serializeRoom(room);
    if (typeof cb === 'function') cb({ ok: true, room: data });
    io.to(`room:${room.code}`).emit('room:update', data);
  });

  socket.on('room:setTeam', (payload = {}, cb) => {
    if (typeof payload === 'function') { cb = payload; payload = {}; }
    if (!payload || typeof payload !== 'object') payload = {};

    const room = findRoom(socket, payload);
    if (!room) { sendError(socket, cb, 'Stanza non trovata'); return; }
    if (room.status !== 'lobby') { sendError(socket, cb, 'Il match è già iniziato'); return; }

    const team = normTeam(payload.team, null);
    if (!team) { sendError(socket, cb, 'Team non valido'); return; }

    const player = room.players.get(socket.id);
    if (player.team === team) {
      applyProfileUpdate(player, payload);
      const data = serializeRoom(room);
      if (typeof cb === 'function') cb({ ok: true, room: data });
      io.to(`room:${room.code}`).emit('room:update', data);
      return;
    }

    if (room.mode === '1v1_equal' && teamCount(room, team) >= 1) {
      sendError(socket, cb, `Team ${team} già occupato in 1v1 Equal`);
      socket.emit('room:update', serializeRoom(room));
      return;
    }

    player.team = team;
    applyProfileUpdate(player, payload);

    const data = serializeRoom(room);
    if (typeof cb === 'function') cb({ ok: true, room: data });
    io.to(`room:${room.code}`).emit('room:update', data);
  });

  socket.on('room:ready', (payload = {}, cb) => {
    if (typeof payload === 'function') { cb = payload; payload = {}; }
    if (!payload || typeof payload !== 'object') payload = {};

    const room = findRoom(socket, payload);
    if (!room) { sendError(socket, cb, 'Stanza non trovata'); return; }
    if (room.status !== 'lobby') { sendError(socket, cb, 'Il match è già iniziato'); return; }

    const player = room.players.get(socket.id);
    const requestedTeam = normTeam(payload.team, null);
    if (requestedTeam && requestedTeam !== player.team) {
      const blocked = room.mode === '1v1_equal' && teamCount(room, requestedTeam) >= 1;
      if (!blocked) player.team = requestedTeam;
    }

    player.ready = Boolean(payload.ready);
    applyProfileUpdate(player, payload);

    const data = serializeRoom(room);
    if (typeof cb === 'function') cb({ ok: true, room: data });
    io.to(`room:${room.code}`).emit('room:update', data);
  });

  socket.on('room:start', (payload = {}, cb) => {
    if (typeof payload === 'function') { cb = payload; payload = {}; }
    if (!payload || typeof payload !== 'object') payload = {};

    const room = findRoom(socket, payload);
    if (!room) { sendError(socket, cb, 'Stanza non trovata'); return; }
    if (room.hostId !== socket.id) { sendError(socket, cb, 'Solo l\'host può avviare il match'); return; }
    if (room.status !== 'lobby') { sendError(socket, cb, 'Il match è già stato avviato'); return; }

    const players = Array.from(room.players.values());
    if (players.length < 2) { sendError(socket, cb, 'Servono almeno 2 giocatori per avviare'); return; }

    if (room.mode === '1v1_equal') {
      if (players.length !== 2 || teamCount(room, 'A') !== 1 || teamCount(room, 'B') !== 1) {
        sendError(socket, cb, 'In 1v1 Equal serve esattamente 1 giocatore per team');
        return;
      }
    }

    if (!players.every(p => p.ready)) {
      sendError(socket, cb, 'Tutti i giocatori devono essere pronti');
      return;
    }

    resetMatchState(room);
    room.status = 'playing';

    const data = serializeRoom(room);
    if (typeof cb === 'function') cb({ ok: true, room: data });
    io.to(`room:${room.code}`).emit('room:started', data);
  });

  // --- SINCRONIZZAZIONE COMBATTIMENTO ---
  socket.on('game:state', (payload = {}) => {
    if (!payload || typeof payload !== 'object') return;
    const room = findRoom(socket, payload);
    if (!room || room.status !== 'playing') return;
    const player = room.players.get(socket.id);
    if (!player) return;

    const src = (payload.state && typeof payload.state === 'object') ? payload.state : payload;
    const state = {};
    for (const [key, value] of Object.entries(src)) {
      if (key === 'state' || key === 'code' || key === 'roomCode') continue;
      if (typeof value === 'string') state[key] = value.slice(0, 64);
      else if (typeof value === 'number' && Number.isFinite(value)) state[key] = value;
      else if (typeof value === 'boolean') state[key] = value;
    }

    // Posizione/direzione entro limiti ragionevoli
    if (typeof state.x === 'number') state.x = Math.max(-5000, Math.min(5000, state.x));
    if (typeof state.y === 'number') state.y = Math.max(-5000, Math.min(5000, state.y));
    if (typeof state.face === 'number') state.face = state.face >= 0 ? 1 : -1;

    // Campi autorevoli lato server (non falsificabili dal client)
    state.id = socket.id;
    state.playerId = socket.id;
    state.name = player.name;
    state.team = player.team;
    state.char = player.char;
    state.sword = player.sword;
    state.hp = player.hp;
    state.maxHp = player.maxHp;
    state.dead = player.hp <= 0;

    socket.to(`room:${room.code}`).emit('game:state', { id: socket.id, state });
  });

  socket.on('game:action', (payload = {}) => {
    if (!payload || typeof payload !== 'object') return;
    const room = findRoom(socket, payload);
    if (!room || room.status !== 'playing') return;
    const player = room.players.get(socket.id);
    if (!player || player.hp <= 0) return;

    const nested = (payload.action && typeof payload.action === 'object') ? payload.action : null;
    const src = nested || payload;
    const action = {};
    for (const [key, value] of Object.entries(src)) {
      if (key === 'action' || key === 'code' || key === 'roomCode') continue;
      if (typeof value === 'string') action[key] = value.slice(0, 32);
      else if (typeof value === 'number' && Number.isFinite(value)) action[key] = value;
      else if (typeof value === 'boolean') action[key] = value;
    }

    const actionName = typeof payload.action === 'string'
      ? payload.action
      : (nested && typeof nested.action === 'string' ? nested.action : '');
    if (actionName) action.action = actionName.slice(0, 24);
    if (typeof action.face === 'number') action.face = action.face >= 0 ? 1 : -1;

    action.id = socket.id;
    action.playerId = socket.id;
    action.team = player.team;

    socket.to(`room:${room.code}`).emit('game:action', action);
  });

  socket.on('game:hit', (payload = {}, cb) => {
    if (!payload || typeof payload !== 'object') return;

    const room = findRoom(socket, payload);
    if (!room || room.status !== 'playing') return;

    const attacker = room.players.get(socket.id);
    if (!attacker || attacker.hp <= 0) return; // chi è a terra non può colpire

    const targetId = String(payload.targetId ?? payload.target ?? payload.victim ?? '').slice(0, 128);
    if (!targetId || targetId === socket.id) return;

    const target = room.players.get(targetId);
    if (!target) return;
    if (target.hp <= 0) return; // già a terra, in attesa di respawn
    if (target.team === attacker.team) return; // niente fuoco amico: evita kill farm

    let damage = Math.round(Number(payload.damage ?? payload.dmg ?? 0));
    if (!Number.isFinite(damage) || damage <= 0) return;
    damage = Math.min(MAX_DAMAGE, damage);

    target.hp = Math.max(0, target.hp - damage);

    io.to(`room:${room.code}`).emit('game:hit', {
      attackerId: socket.id,
      attacker: socket.id,
      targetId: target.id,
      target: target.id,
      damage,
      hp: target.hp,
      crit: Boolean(payload.crit),
      heavy: Boolean(payload.heavy)
    });

    if (target.hp === 0) {
      handleKill(room, attacker, target);
    }

    if (typeof cb === 'function') cb({ ok: true, hp: target.hp });
  });

  socket.on('game:rematch', (payload = {}, cb) => {
    if (typeof payload === 'function') { cb = payload; payload = {}; }
    if (!payload || typeof payload !== 'object') payload = {};

    const room = findRoom(socket, payload);
    if (!room) { sendError(socket, cb, 'Stanza non trovata'); return; }
    if (room.status === 'lobby') { sendError(socket, cb, 'Il match non è ancora iniziato'); return; }
    if (room.status === 'playing' && room.hostId !== socket.id) {
      sendError(socket, cb, 'Solo l\'host può riavviare il match in corso');
      return;
    }
    if (room.players.size < 2) { sendError(socket, cb, 'Servono almeno 2 giocatori per la rivincita'); return; }

    resetMatchState(room);
    room.status = 'playing';

    const data = serializeRoom(room);
    if (typeof cb === 'function') cb({ ok: true, room: data });
    io.to(`room:${room.code}`).emit('room:started', data);
  });

  // --- CHAT DI STANZA ---
  socket.on('room:chat', (payload, cb) => {
    if (typeof payload === 'string') payload = { text: payload };
    if (!payload || typeof payload !== 'object') return;

    const room = findRoom(socket, payload);
    if (!room) {
      if (typeof cb === 'function') cb({ ok: false, error: 'Stanza non trovata' });
      return;
    }

    const text = cleanText(payload.text ?? payload.message ?? payload.msg, 300);
    if (!text) return;

    const player = room.players.get(socket.id);
    const name = (player && player.name) || cleanText(payload.name ?? payload.sender, 18, 'Player');

    io.to(`room:${room.code}`).emit('room:chat', {
      sender: name,
      name,
      team: player ? player.team : undefined,
      text,
      timestamp: Date.now()
    });
  });

  // --- GRUPPI CHAT ---
  socket.on('group:join', ({ groupId, name } = {}) => {
    const id = String(groupId || 'global').trim().slice(0, 48);
    if (!chatGroups.has(id)) {
      chatGroups.set(id, { id, name: name || id, messages: [] });
    }
    socket.join(`group:${id}`);
    socket.emit('group:history', chatGroups.get(id).messages.slice(-50));
  });

  socket.on('group:message', ({ groupId, sender, text } = {}) => {
    const id = String(groupId || 'global').trim().slice(0, 48);
    const clean = cleanText(text, 300);
    if (!clean) return;

    if (!chatGroups.has(id)) {
      chatGroups.set(id, { id, name: id, messages: [] });
    }

    const msg = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      sender: cleanText(sender, 32, 'Player'),
      text: clean,
      timestamp: Date.now()
    };
    const group = chatGroups.get(id);
    group.messages.push(msg);
    if (group.messages.length > 100) group.messages.shift();

    io.to(`group:${id}`).emit('group:message', msg);
  });

  // --- DISCONNESSIONE ---
  socket.on('disconnect', () => {
    removeSocketFromRooms(socket);
    console.log('Disconnesso:', socket.id);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server attivo sulla porta ${PORT}`);
});
