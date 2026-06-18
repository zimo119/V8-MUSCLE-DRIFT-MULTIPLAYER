const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// Serve static files (index.html etc.)
app.use(express.static(__dirname));

// === Room Management ===
const rooms = new Map();

function generateRoomId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let result = '';
  for (let i = 0; i < 6; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  // Ensure uniqueness
  if (rooms.has(result)) return generateRoomId();
  return result;
}

function getRoomByPlayerId(playerId) {
  for (let [roomId, room] of rooms) {
    if (room.players.find(p => p.id === playerId)) {
      return room;
    }
  }
  return null;
}

function broadcastPlayers(room) {
  const playerList = room.players.map(p => ({
    id: p.id,
    name: p.name,
    carIndex: p.carIndex,
    ready: p.ready,
    isHost: p.id === room.host
  }));
  io.to(room.id).emit('players-update', playerList);
}

function broadcastRoomSettings(room) {
  io.to(room.id).emit('room-settings-update', {
    trackIndex: room.trackIndex,
    isDay: room.isDay
  });
}

function broadcastRankings(room) {
  // Sort players by: lapCount (desc) -> bestTime (asc) -> bestLapScore (desc)
  const sorted = [...room.players].sort((a, b) => {
    if (b.lapCount !== a.lapCount) return b.lapCount - a.lapCount;
    if (a.bestTime !== b.bestTime) return a.bestTime - b.bestTime;
    return (b.bestLapScore || 0) - (a.bestLapScore || 0);
  });

  const rankings = sorted.map((p, index) => ({
    id: p.id,
    name: p.name,
    carIndex: p.carIndex,
    lapCount: p.lapCount || 1,
    bestTime: p.bestTime || 999999,
    currentLapScore: p.currentLapScore || 0,
    bestLapScore: p.bestLapScore || 0,
    rank: index + 1
  }));

  io.to(room.id).emit('race-rankings-update', rankings);
}

// === Socket.io Connection Handler ===
io.on('connection', (socket) => {
  console.log(`[CONNECT] Player connected: ${socket.id}`);

  // --- Create Room ---
  socket.on('create-room', (data) => {
    // Leave any existing room first
    const oldRoom = getRoomByPlayerId(socket.id);
    if (oldRoom) {
      socket.leave(oldRoom.id);
      oldRoom.players = oldRoom.players.filter(p => p.id !== socket.id);
      if (oldRoom.players.length === 0) {
        rooms.delete(oldRoom.id);
      } else {
        broadcastPlayers(oldRoom);
      }
    }

    const roomId = generateRoomId();
    const playerName = data.playerName || `Player${Math.floor(Math.random() * 1000)}`;

    rooms.set(roomId, {
      id: roomId,
      host: socket.id,
      players: [{
        id: socket.id,
        name: playerName,
        carIndex: data.carIndex || 0,
        ready: false,
        lapCount: 1,
        lapTime: 0,
        bestTime: 999999,
        currentLapScore: 0,
        bestLapScore: 0
      }],
      status: 'waiting',
      trackIndex: 0,
      isDay: false
    });

    socket.join(roomId);
    console.log(`[ROOM] Created room ${roomId} by ${playerName} (${socket.id})`);

    socket.emit('room-created', { roomId: roomId, isHost: true });
    broadcastPlayers(rooms.get(roomId));
    broadcastRoomSettings(rooms.get(roomId));
  });

  // --- Join Room ---
  socket.on('join-room', (data) => {
    const roomId = (data.roomId || '').toUpperCase().trim();
    const room = rooms.get(roomId);

    if (!room) {
      socket.emit('join-error', { message: 'Room does not exist!' });
      return;
    }

    if (room.players.length >= 4) {
      socket.emit('join-error', { message: 'Room is full! (Max 4 players)' });
      return;
    }

    if (room.status !== 'waiting') {
      socket.emit('join-error', { message: 'Race already in progress!' });
      return;
    }

    const playerName = data.playerName || `Player${Math.floor(Math.random() * 1000)}`;

    room.players.push({
      id: socket.id,
      name: playerName,
      carIndex: data.carIndex || 0,
      ready: false,
      lapCount: 1,
      lapTime: 0,
      bestTime: 999999,
      currentLapScore: 0,
      bestLapScore: 0
    });

    socket.join(roomId);
    console.log(`[ROOM] ${playerName} (${socket.id}) joined room ${roomId}`);

    socket.emit('room-joined', { roomId: roomId, isHost: false });
    broadcastPlayers(room);
    broadcastRoomSettings(room);
  });

  // --- Player Ready Toggle ---
  socket.on('player-ready', (data) => {
    const room = getRoomByPlayerId(socket.id);
    if (!room) return;

    const player = room.players.find(p => p.id === socket.id);
    if (player) {
      player.ready = data.ready;
      broadcastPlayers(room);

      // Notify host if all players are ready
      const allReady = room.players.every(p => p.ready);
      const hostSocket = io.sockets.sockets.get(room.host);
      if (hostSocket) {
        hostSocket.emit('all-ready-update', { allReady: allReady && room.players.length >= 2 });
      }
    }
  });

  // --- Player Changed Car ---
  socket.on('player-car-changed', (data) => {
    const room = getRoomByPlayerId(socket.id);
    if (!room) return;

    const player = room.players.find(p => p.id === socket.id);
    if (player) {
      player.carIndex = data.carIndex;
      broadcastPlayers(room);
    }
  });

  // --- Host: Select Track ---
  socket.on('host-select-track', (data) => {
    const room = getRoomByPlayerId(socket.id);
    if (!room || room.host !== socket.id) return;

    room.trackIndex = data.trackIndex;
    broadcastRoomSettings(room);
    console.log(`[ROOM] ${room.id} track changed to ${data.trackIndex}`);
  });

  // --- Host: Toggle Day/Night ---
  socket.on('host-select-time', (data) => {
    const room = getRoomByPlayerId(socket.id);
    if (!room || room.host !== socket.id) return;

    room.isDay = data.isDay;
    broadcastRoomSettings(room);
    console.log(`[ROOM] ${room.id} time set to ${data.isDay ? 'Day' : 'Night'}`);
  });

  // --- Host: Start Race ---
  socket.on('start-race', () => {
    const room = getRoomByPlayerId(socket.id);
    if (!room || room.host !== socket.id) return;

    const allReady = room.players.every(p => p.ready);
    if (!allReady || room.players.length < 2) {
      socket.emit('start-error', { message: 'Not all players are ready!' });
      return;
    }

    room.status = 'countdown';
    console.log(`[RACE] Starting countdown in room ${room.id}`);

    // Reset all player stats
    room.players.forEach(p => {
      p.lapCount = 1;
      p.lapTime = 0;
      p.bestTime = 999999;
      p.currentLapScore = 0;
      p.bestLapScore = 0;
    });

    // Countdown: 3, 2, 1, GO!
    let count = 3;
    io.to(room.id).emit('countdown', { count: count });

    const countdownInterval = setInterval(() => {
      count--;
      io.to(room.id).emit('countdown', { count: count });

      if (count < 0) {
        clearInterval(countdownInterval);
        room.status = 'racing';

        // Send each player their grid position
        room.players.forEach((p, index) => {
          const playerSocket = io.sockets.sockets.get(p.id);
          if (playerSocket) {
            playerSocket.emit('race-start', {
              trackIndex: room.trackIndex,
              isDay: room.isDay,
              gridIndex: index,
              totalPlayers: room.players.length,
              playerCarIndex: p.carIndex
            });
          }
        });

        console.log(`[RACE] Race started in room ${room.id}`);
      }
    }, 1000);
  });

  // --- Player State Update (position, velocity, etc.) ---
  socket.on('player-state', (state) => {
    const room = getRoomByPlayerId(socket.id);
    if (!room || room.status !== 'racing') return;

    // Broadcast to other players in the room
    socket.to(room.id).emit('player-state-update', {
      playerId: socket.id,
      state: state
    });
  });

  // --- Player Lap Complete ---
  socket.on('lap-complete', (data) => {
    const room = getRoomByPlayerId(socket.id);
    if (!room || room.status !== 'racing') return;

    const player = room.players.find(p => p.id === socket.id);
    if (player) {
      player.lapCount = data.lapCount;
      player.lapTime = data.lapTime;
      player.bestTime = data.bestTime;
      player.currentLapScore = data.currentLapScore;
      player.bestLapScore = data.bestLapScore;

      console.log(`[RACE] ${player.name} completed lap ${data.lapCount} in ${data.lapTime.toFixed(2)}s`);
      broadcastRankings(room);
    }
  });

  // --- Player Disconnect ---
  socket.on('disconnect', () => {
    console.log(`[DISCONNECT] Player disconnected: ${socket.id}`);
    const room = getRoomByPlayerId(socket.id);
    if (!room) return;

    const playerName = room.players.find(p => p.id === socket.id)?.name || 'Unknown';
    room.players = room.players.filter(p => p.id !== socket.id);

    if (room.players.length === 0) {
      rooms.delete(room.id);
      console.log(`[ROOM] Room ${room.id} deleted (empty)`);
    } else {
      // Transfer host if needed
      if (room.host === socket.id) {
        room.host = room.players[0].id;
        room.players[0].ready = false; // New host needs to re-ready
        console.log(`[ROOM] Host transferred to ${room.players[0].name} in room ${room.id}`);

        const newHostSocket = io.sockets.sockets.get(room.host);
        if (newHostSocket) {
          newHostSocket.emit('host-transferred', {});
        }
      }

      // Notify others
      socket.to(room.id).emit('player-disconnected', { playerId: socket.id, name: playerName });
      broadcastPlayers(room);

      // Update rankings if racing
      if (room.status === 'racing') {
        broadcastRankings(room);
      }
    }
  });
});

// === Start Server ===
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('=======================================');
  console.log('  V8 Muscle Drift - Multiplayer Server');
  console.log('=======================================');
  console.log(`  Server running on port ${PORT}`);
  console.log(`  Local: http://localhost:${PORT}`);
  console.log('=======================================');
});
