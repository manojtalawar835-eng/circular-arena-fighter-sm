
import express from 'express';
import http from 'http';
import path from 'path';
import cors from 'cors';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';

interface HttpPlayer {
  playerId: string;
  slot: 'p1' | 'p2';
  name: string;
  vx: number;
  vy: number;
  lastSeen: number;
}

interface GameEvent {
  id: string;
  type: string;
  data?: unknown;
  time: number;
}

interface Room {
  code: string;
  createdAt: number;
  p1: HttpPlayer | null;
  p2: HttpPlayer | null;
  events: GameEvent[];
  restartCounter: number;
  wsClients: Map<string, WebSocket>;
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const ROOM_LIFETIME = 30 * 60 * 1000;
const PLAYER_TIMEOUT = 20 * 1000;

async function startServer() {
  const app = express();
  const server = http.createServer(app);

  app.use(cors({
    origin: process.env.CLIENT_ORIGIN
      ? process.env.CLIENT_ORIGIN.split(',')
      : true
  }));

  app.use(express.json({ limit: '1mb' }));

  const rooms = new Map<string, Room>();

  function generateId(): string {
    return 'p-' + crypto.randomUUID();
  }

  function generateRoomCode(): string {
    let code: string;

    do {
      code = Math.floor(1000 + Math.random() * 9000).toString();
    } while (rooms.has(code));

    return code;
  }

  function cleanName(value: unknown, fallback: string): string {
    if (typeof value !== 'string') return fallback;

    const name = value.trim().slice(0, 25);

    return name || fallback;
  }

  function getPlayer(room: Room, playerId: string) {
    if (room.p1?.playerId === playerId) return room.p1;
    if (room.p2?.playerId === playerId) return room.p2;
    return null;
  }

  function broadcast(room: Room, message: object) {
    const data = JSON.stringify(message);

    room.wsClients.forEach((ws) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(data);
      }
    });
  }

  function createRoom(name: string) {
    const code = generateRoomCode();
    const playerId = generateId();

    const player: HttpPlayer = {
      playerId,
      slot: 'p1',
      name,
      vx: 0,
      vy: 0,
      lastSeen: Date.now()
    };

    const room: Room = {
      code,
      createdAt: Date.now(),
      p1: player,
      p2: null,
      events: [],
      restartCounter: 0,
      wsClients: new Map()
    };

    rooms.set(code, room);

    return { room, player };
  }

  function joinRoom(room: Room, name: string) {
    if (room.p2 && Date.now() - room.p2.lastSeen < PLAYER_TIMEOUT) {
      return null;
    }

    if (room.p2) {
      room.wsClients.delete(room.p2.playerId);
    }

    const player: HttpPlayer = {
      playerId: generateId(),
      slot: 'p2',
      name,
      vx: 0,
      vy: 0,
      lastSeen: Date.now()
    };

    room.p2 = player;

    broadcast(room, {
      type: 'OPPONENT_JOINED',
      opponentName: name,
      code: room.code
    });

    return player;
  }

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'Circular Arena Fighter 2.0',
      activeRooms: rooms.size,
      timestamp: Date.now()
    });
  });

  // Create room
  app.post('/api/rooms/create', (req, res) => {
    const name = cleanName(req.body?.name, 'Player 1');

    const { room, player } = createRoom(name);

    res.status(201).json({
      success: true,
      code: room.code,
      playerId: player.playerId,
      slot: player.slot,
      name: player.name
    });
  });

  // Join room
  app.post('/api/rooms/join', (req, res) => {
    const code = String(req.body?.code || '').trim();

    if (!/^\d{4}$/.test(code)) {
      return res.status(400).json({
        success: false,
        error: 'Enter a valid 4-digit room code.'
      });
    }

    const room = rooms.get(code);

    if (!room) {
      return res.status(404).json({
        success: false,
        error: 'Room not found.'
      });
    }

    const name = cleanName(req.body?.name, 'Player 2');
    const player = joinRoom(room, name);

    if (!player) {
      return res.status(409).json({
        success: false,
        error: 'Room is full.'
      });
    }

    res.json({
      success: true,
      code,
      playerId: player.playerId,
      slot: player.slot,
      name: player.name,
      opponentName: room.p1?.name || 'Player 1'
    });
  });

  // Send movement input
  app.post('/api/rooms/input', (req, res) => {
    const { code, playerId, vx, vy, event, restart } = req.body || {};

    const room = rooms.get(String(code || '').trim());

    if (!room) {
      return res.status(404).json({
        success: false,
        error: 'Room not found.'
      });
    }

    if (typeof playerId !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Invalid player ID.'
      });
    }

    const player = getPlayer(room, playerId);

    if (!player) {
      return res.status(403).json({
        success: false,
        error: 'Player is not a member of this room.'
      });
    }

    const validNumber = (v: unknown) =>
      typeof v === 'number' && Number.isFinite(v);

    if (
      (vx !== undefined && !validNumber(vx)) ||
      (vy !== undefined && !validNumber(vy))
    ) {
      return res.status(400).json({
        success: false,
        error: 'Invalid movement values.'
      });
    }

    player.vx = Math.max(-1, Math.min(1, vx ?? 0));
    player.vy = Math.max(-1, Math.min(1, vy ?? 0));
    player.lastSeen = Date.now();

    if (restart === true) {
      room.restartCounter++;
    }

    if (event && typeof event.type === 'string') {
      room.events.push({
        id: generateId(),
        type: event.type.slice(0, 40),
        data: event.data,
        time: Date.now()
      });

      if (room.events.length > 20) {
        room.events.shift();
      }
    }

    broadcast(room, {
      type: 'PLAYER_INPUT',
      playerId,
      slot: player.slot,
      vx: player.vx,
      vy: player.vy
    });

    res.json({ success: true });
  });

  // Poll room state
  app.get('/api/rooms/:code/poll', (req, res) => {
    const room = rooms.get(req.params.code.trim());
    const playerId = String(req.query.playerId || '');

    if (!room) {
      return res.status(404).json({
        success: false,
        error: 'Room not found.'
      });
    }

    const player = getPlayer(room, playerId);

    if (!player) {
      return res.status(403).json({
        success: false,
        error: 'Invalid player.'
      });
    }

    player.lastSeen = Date.now();

    const opponent =
      player.slot === 'p1' ? room.p2 : room.p1;

    const opponentActive =
      !!opponent &&
      Date.now() - opponent.lastSeen < PLAYER_TIMEOUT;

    res.json({
      success: true,
      code: room.code,
      hasOpponent: opponentActive,
      opponentName: opponentActive ? opponent?.name : null,
      opponentSlot: opponent?.slot || null,
      opponentVx: opponentActive ? opponent!.vx : 0,
      opponentVy: opponentActive ? opponent!.vy : 0,
      restartCounter: room.restartCounter,
      events: room.events.filter(
        event => Date.now() - event.time < 3000
      )
    });
  });

  // WebSocket server
  const wss = new WebSocketServer({
    server,
    path: '/ws'
  });

  wss.on('connection', (ws: WebSocket) => {
    let currentRoomCode: string | null = null;
    let currentPlayerId: string | null = null;

    ws.on('message', (rawData) => {
      try {
        const msg = JSON.parse(rawData.toString());

        if (msg.type === 'CREATE_ROOM') {
          if (currentRoomCode) return;

          const name = cleanName(msg.name, 'Player 1');
          const { room, player } = createRoom(name);

          room.wsClients.set(player.playerId, ws);

          currentRoomCode = room.code;
          currentPlayerId = player.playerId;

          ws.send(JSON.stringify({
            type: 'ROOM_CREATED',
            code: room.code,
            playerId: player.playerId,
            slot: 'p1',
            name: player.name
          }));
        }

        else if (msg.type === 'JOIN_ROOM') {
          if (currentRoomCode) return;

          const code = String(msg.code || '').trim();
          const room = rooms.get(code);

          if (!room) {
            ws.send(JSON.stringify({
              type: 'ERROR',
              message: 'Room not found.'
            }));
            return;
          }

          const player = joinRoom(
            room,
            cleanName(msg.name, 'Player 2')
          );

          if (!player) {
            ws.send(JSON.stringify({
              type: 'ERROR',
              message: 'Room is full.'
            }));
            return;
          }

          room.wsClients.set(player.playerId, ws);

          currentRoomCode = code;
          currentPlayerId = player.playerId;

          ws.send(JSON.stringify({
            type: 'ROOM_JOINED',
            code,
            playerId: player.playerId,
            slot: player.slot,
            name: player.name,
            opponentName: room.p1?.name
          }));
        }

        else if (msg.type === 'GAME_INPUT') {
          if (!currentRoomCode || !currentPlayerId) return;

          const room = rooms.get(currentRoomCode);
          if (!room) return;

          const player = getPlayer(room, currentPlayerId);
          if (!player) return;

          if (
            typeof msg.vx !== 'number' ||
            typeof msg.vy !== 'number' ||
            !Number.isFinite(msg.vx) ||
            !Number.isFinite(msg.vy)
          ) return;

          player.vx = Math.max(-1, Math.min(1, msg.vx));
          player.vy = Math.max(-1, Math.min(1, msg.vy));
          player.lastSeen = Date.now();

          room.wsClients.forEach((client, id) => {
            if (
              id !== currentPlayerId &&
              client.readyState === WebSocket.OPEN
            ) {
              client.send(JSON.stringify({
                type: 'OPPONENT_INPUT',
                playerId: currentPlayerId,
                vx: player.vx,
                vy: player.vy,
                slot: player.slot
              }));
            }
          });
        }

      } catch {
        ws.send(JSON.stringify({
          type: 'ERROR',
          message: 'Invalid message.'
        }));
      }
    });

    ws.on('close', () => {
      if (!currentRoomCode || !currentPlayerId) return;

      const room = rooms.get(currentRoomCode);
      if (!room) return;

      room.wsClients.delete(currentPlayerId);

      const player = getPlayer(room, currentPlayerId);

      if (player) {
        player.vx = 0;
        player.vy = 0;
      }

      broadcast(room, {
        type: 'PLAYER_DISCONNECTED',
        playerId: currentPlayerId
      });
    });

    ws.on('error', (error) => {
      console.error('WebSocket error:', error.message);
    });
  });

  // Clean expired rooms
  const cleanup = setInterval(() => {
    const now = Date.now();

    for (const [code, room] of rooms.entries()) {
      if (now - room.createdAt > ROOM_LIFETIME) {
        broadcast(room, {
          type: 'ROOM_EXPIRED',
          code
        });

        room.wsClients.forEach(ws => ws.close());
        rooms.delete(code);
      }
    }
  }, 5 * 60 * 1000);

  // Frontend serving
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true
      },
      appType: 'spa'
    });

    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');

    app.use(express.static(distPath));

    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.listen(PORT, HOST, () => {
    console.log(
      `Circular Arena Fighter running on http://${HOST}:${PORT}`
    );
  });

  process.on('SIGTERM', () => {
    clearInterval(cleanup);
    wss.close();
    server.close();
  });
}

startServer().catch(error => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
