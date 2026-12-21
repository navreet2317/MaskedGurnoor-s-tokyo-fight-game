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

// Stato in memoria (account/classifica restano su Supabase)
const rooms = new Map();       // roomCode -> { code, mode, hostId, status, players: Map }
const chatGroups = new Map();  // groupId -> { id, name, messages: [] }

function makeCode(len = 5) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function serializeRoom(room) {
  return {
    code: room.code,
    mode: room.mode,
    hostId: room.hostId,
    status: room.status,
    players: Array.from(room.players.values())
  };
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

  // --- STANZE (1v1, 2v1, 3v1, N vs M) ---
  socket.on('room:create', (payload = {}, cb) => {
    let code = makeCode();
    while (rooms.has(code)) code = makeCode();

    const mode = payload.mode || 'custom'; // '1v1', '2v1', '3v1', 'custom'
    const player = {
      id: socket.id,
      userId: payload.userId || socket.id,
      name: payload.name || 'Player',
      team: payload.team || 'A',
      fighter: payload.fighter || 'default',
      blade: payload.blade || 'default',
      hp: payload.hp || 100,
      ready: false
    };

    const room = {
      code,
      mode,
      hostId: socket.id,
      status: 'lobby', // 'lobby' | 'playing' | 'finished'
      players: new Map([[socket.id, player]])
    };

    rooms.set(code, room);
    socket.join(`room:${code}`);

    const data = serializeRoom(room);
    if (cb) cb({ ok: true, room: data });
    io.to(`room:${code}`).emit('room:update', data);
  });

  socket.on('room:join', (payload = {}, cb) => {
    const code = String(payload.code || '').toUpperCase().trim();
    const room = rooms.get(code);
    if (!room) {
      if (cb) cb({ ok: false, error: 'Stanza non trovata' });
      return;
    }

    const player = {
      id: socket.id,
      userId: payload.userId || socket.id,
      name: payload.name || 'Player',
      team: payload.team || (room.players.size % 2 === 0 ? 'A' : 'B'),
      fighter: payload.fighter || 'default',
      blade: payload.blade || 'default',
      hp: payload.hp || 100,
      ready: false
    };

    room.players.set(socket.id, player);
    socket.join(`room:${code}`);

    const data = serializeRoom(room);
    if (cb) cb({ ok: true, room: data });
    io.to(`room:${code}`).emit('room:update', data);
  });

  socket.on('room:setTeam', ({ code, team }) => {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room || !room.players.has(socket.id)) return;
    if (team !== 'A' && team !== 'B') return;

    room.players.get(socket.id).team = team;
    io.to(`room:${room.code}`).emit('room:update', serializeRoom(room));
  });

  socket.on('room:ready', ({ code, ready }) => {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room || !room.players.has(socket.id)) return;

    room.players.get(socket.id).ready = Boolean(ready);
    io.to(`room:${room.code}`).emit('room:update', serializeRoom(room));
  });

  socket.on('room:start', ({ code }) => {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room || room.hostId !== socket.id) return;

    room.status = 'playing';
    io.to(`room:${room.code}`).emit('room:started', serializeRoom(room));
  });

  // --- SINCRONIZZAZIONE COMBATTIMENTO ---
  socket.on('game:state', ({ code, state }) => {
    const roomCode = String(code || '').toUpperCase();
    socket.to(`room:${roomCode}`).emit('game:state', {
      id: socket.id,
      state
    });
  });

  socket.on('game:action', ({ code, action }) => {
    const roomCode = String(code || '').toUpperCase();
    socket.to(`room:${roomCode}`).emit('game:action', {
      id: socket.id,
      action
    });
  });

  socket.on('game:hit', ({ code, targetId, damage, hp }) => {
    const roomCode = String(code || '').toUpperCase();
    const room = rooms.get(roomCode);
    if (!room) return;

    const target = room.players.get(targetId);
    if (target && typeof hp === 'number') {
      target.hp = Math.max(0, hp);
    }

    io.to(`room:${roomCode}`).emit('game:hit', {
      attackerId: socket.id,
      targetId,
      damage,
      hp: target ? target.hp : hp
    });
  });

  socket.on('game:end', ({ code, winnerTeam }) => {
    const roomCode = String(code || '').toUpperCase();
    const room = rooms.get(roomCode);
    if (!room) return;

    room.status = 'finished';
    io.to(`room:${roomCode}`).emit('game:end', { winnerTeam });
  });

  // --- CHAT DI STANZA ---
  socket.on('room:chat', ({ code, sender, text }) => {
    const roomCode = String(code || '').toUpperCase();
    const cleanText = String(text || '').trim().slice(0, 300);
    if (!cleanText) return;

    io.to(`room:${roomCode}`).emit('room:chat', {
      sender: String(sender || 'Player').slice(0, 32),
      text: cleanText,
      timestamp: Date.now()
    });
  });

  // --- GRUPPI CHAT ---
  socket.on('group:join', ({ groupId, name }) => {
    const id = String(groupId || 'global').trim().slice(0, 48);
    if (!chatGroups.has(id)) {
      chatGroups.set(id, { id, name: name || id, messages: [] });
    }
    socket.join(`group:${id}`);
    socket.emit('group:history', chatGroups.get(id).messages.slice(-50));
  });

  socket.on('group:message', ({ groupId, sender, text }) => {
    const id = String(groupId || 'global').trim().slice(0, 48);
    const cleanText = String(text || '').trim().slice(0, 300);
    if (!cleanText) return;

    if (!chatGroups.has(id)) {
      chatGroups.set(id, { id, name: id, messages: [] });
    }

    const msg = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      sender: String(sender || 'Player').slice(0, 32),
      text: cleanText,
      timestamp: Date.now()
    };

    const group = chatGroups.get(id);
    group.messages.push(msg);
    if (group.messages.length > 100) group.messages.shift();

    io.to(`group:${id}`).emit('group:message', msg);
  });

  // --- DISCONNESSIONE ---
  socket.on('disconnect', () => {
    for (const [code, room] of rooms.entries()) {
      if (!room.players.has(socket.id)) continue;

      room.players.delete(socket.id);
      if (room.players.size === 0) {
        rooms.delete(code);
        continue;
      }

      if (room.hostId === socket.id) {
        room.hostId = room.players.keys().next().value;
      }

      io.to(`room:${code}`).emit('room:update', serializeRoom(room));
    }
    console.log('Disconnesso:', socket.id);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server attivo sulla porta ${PORT}`);
});
