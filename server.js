// The OASIS VR - Internet Multiplayer WebSocket Relay & Room Directory
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const { initStore, handleMapsRequest } = require("./maps_api");
const { initOwnerStore, handleOwnerRequest } = require("./owner_api");
const { handleMapGenRequest } = require("./mapgen_api");
initStore();
initOwnerStore();

const PORT = parseInt(process.env.PORT || "10000", 10);
const rooms = new Map(); // roomId -> { roomId, hostId, hostName, world, maxPlayers, createdAt, clients: Map<playerId, client> }

function clamp(n, min, max) {
  const v = Number.isFinite(n) ? Math.floor(n) : min;
  return Math.max(min, Math.min(max, v));
}

function sanitizeStr(s, maxLen = 64) {
  if (typeof s !== "string") return "";
  return s.replace(/[\r\n\t]/g, " ").trim().slice(0, maxLen);
}

function serializeRoom(room) {
  return {
    roomId: room.roomId,
    hostName: room.hostName,
    world: room.world,
    playerCount: room.clients.size,
    maxPlayers: room.maxPlayers,
    createdAt: room.createdAt
  };
}

function getRoomList() {
  const list = [];
  for (const room of rooms.values()) {
    if (room.clients.size > 0) {
      list.push(serializeRoom(room));
    }
  }
  return list;
}

function sendJson(ws, obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function broadcast(room, obj, excludeId = null) {
  const payload = JSON.stringify(obj);
  for (const [pid, client] of room.clients.entries()) {
    if (pid !== excludeId && client.ws.readyState === 1) {
      client.ws.send(payload);
    }
  }
}

function leaveCurrentRoom(client) {
  if (!client.roomId) return;
  const room = rooms.get(client.roomId);
  const pid = client.playerId;
  client.roomId = null;
  if (!room) return;
  room.clients.delete(pid);
  broadcast(room, { type: "peer_left", playerId: pid });
  if (room.clients.size === 0) {
    rooms.delete(room.roomId);
  } else if (room.hostId === pid) {
    const next = room.clients.values().next().value;
    if (next) {
      room.hostId = next.playerId;
      room.hostName = next.username || room.hostName;
    }
  }
}

const server = http.createServer(async (req, res) => {
  if (await handleOwnerRequest(req, res)) return;
  if (await handleMapsRequest(req, res)) return;
  if (await handleMapGenRequest(req, res)) return;
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.url === "/healthz" || req.url === "/") {
    let totalPlayers = 0;
    for (const r of rooms.values()) totalPlayers += r.clients.size;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "the-oasis-relay", voice: true, aiMapsApi: true, aiMapGen: true, ownerApi: true, rooms: rooms.size, players: totalPlayers }));
    return;
  }
  if (req.url === "/rooms") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ rooms: getRoomList() }));
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
});

const wss = new WebSocketServer({ server });

wss.on("connection", (ws) => {
  const client = {
    playerId: crypto.randomBytes(6).toString("hex"),
    ws,
    roomId: null,
    username: "QuestPlayer",
    badge: "",
    world: 0,
    avatarId: "free_avatar_1",
    isAlive: true,
    lastState: null
  };

  ws.on("pong", () => { client.isAlive = true; });

  sendJson(ws, { type: "welcome", playerId: client.playerId });

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== "string") return;

    switch (msg.type) {
      case "list_rooms": {
        sendJson(ws, { type: "rooms", rooms: getRoomList() });
        break;
      }

      case "host": {
        leaveCurrentRoom(client);
        const roomId = crypto.randomBytes(4).toString("hex");
        const maxPlayers = clamp(msg.maxPlayers ?? 16, 2, 32);
        client.username = sanitizeStr(msg.hostName || client.username || "QuestPlayer", 32) || "QuestPlayer";
        client.badge = sanitizeStr(msg.badge || "", 24);
        client.world = Number.isFinite(msg.world) ? Math.floor(msg.world) : 0;
        client.avatarId = sanitizeStr(msg.avatarId || "free_avatar_1", 48);

        const room = {
          roomId,
          hostId: client.playerId,
          hostName: client.username,
          world: client.world,
          maxPlayers,
          createdAt: Date.now(),
          clients: new Map([[client.playerId, client]])
        };
        rooms.set(roomId, room);
        client.roomId = roomId;
        sendJson(ws, {
          type: "hosted",
          roomId,
          playerId: client.playerId,
          hostName: room.hostName,
          world: room.world,
          maxPlayers: room.maxPlayers
        });
        break;
      }

      case "join": {
        const roomId = sanitizeStr(msg.roomId || "", 32);
        const room = rooms.get(roomId);
        if (!room) {
          sendJson(ws, { type: "error", code: "room_not_found", message: "Room not found" });
          return;
        }
        if (room.clients.size >= room.maxPlayers && !room.clients.has(client.playerId)) {
          sendJson(ws, { type: "error", code: "room_full", message: "Room is full" });
          return;
        }
        leaveCurrentRoom(client);
        client.username = sanitizeStr(msg.username || client.username || "QuestPlayer", 32) || "QuestPlayer";
        client.badge = sanitizeStr(msg.badge || "", 24);
        client.world = Number.isFinite(msg.world) ? Math.floor(msg.world) : room.world;
        client.avatarId = sanitizeStr(msg.avatarId || "free_avatar_1", 48);
        client.roomId = roomId;

        const existingPeers = [];
        for (const peer of room.clients.values()) {
          existingPeers.push({
            playerId: peer.playerId,
            username: peer.username,
            badge: peer.badge,
            world: peer.world,
            avatarId: peer.avatarId,
            state: peer.lastState
          });
        }
        room.clients.set(client.playerId, client);

        sendJson(ws, {
          type: "joined",
          roomId,
          playerId: client.playerId,
          hostName: room.hostName,
          world: room.world,
          maxPlayers: room.maxPlayers,
          peers: existingPeers
        });
        broadcast(room, {
          type: "peer_joined",
          playerId: client.playerId,
          username: client.username,
          badge: client.badge,
          world: client.world,
          avatarId: client.avatarId
        }, client.playerId);
        break;
      }

      case "update_room": {
        if (!client.roomId) return;
        const room = rooms.get(client.roomId);
        if (!room) return;
        if (typeof msg.hostName === "string" && msg.hostName.trim()) {
          client.username = sanitizeStr(msg.hostName, 32);
          if (room.hostId === client.playerId) room.hostName = client.username;
        }
        if (Number.isFinite(msg.world)) {
          client.world = Math.floor(msg.world);
          if (room.hostId === client.playerId) room.world = client.world;
        }
        break;
      }

      case "state": {
        if (!client.roomId) return;
        const room = rooms.get(client.roomId);
        if (!room) return;
        if (typeof msg.username === "string" && msg.username.trim()) client.username = sanitizeStr(msg.username, 32);
        if (typeof msg.badge === "string") client.badge = sanitizeStr(msg.badge, 24);
        if (Number.isFinite(msg.world)) client.world = Math.floor(msg.world);
        if (typeof msg.avatarId === "string" && msg.avatarId) client.avatarId = sanitizeStr(msg.avatarId, 48);

        const stateMsg = {
          type: "peer_state",
          playerId: client.playerId,
          username: client.username,
          badge: client.badge,
          world: client.world,
          avatarId: client.avatarId,
          x: Number(msg.x) || 0,
          y: Number(msg.y) || 0,
          z: Number(msg.z) || 0,
          yaw: Number(msg.yaw) || 0,
          pitch: Number(msg.pitch) || 0,
          lx: Number(msg.lx) || 0,
          ly: Number(msg.ly) || 0,
          lz: Number(msg.lz) || 0,
          rx: Number(msg.rx) || 0,
          ry: Number(msg.ry) || 0,
          rz: Number(msg.rz) || 0,
          speaking: Boolean(msg.speaking)
        };
        client.lastState = stateMsg;
        broadcast(room, stateMsg, client.playerId);
        break;
      }

      case "combat": {
        if (!client.roomId) return;
        const room = rooms.get(client.roomId);
        if (!room) return;
        broadcast(room, {
          type: "peer_combat",
          fromId: client.playerId,
          fromUser: client.username,
          action: sanitizeStr(msg.action || "fire", 24),
          targetId: sanitizeStr(msg.targetId || "", 32),
          damage: Number(msg.damage) || 0,
          ox: Number(msg.ox) || 0,
          oy: Number(msg.oy) || 0,
          oz: Number(msg.oz) || 0,
          dx: Number(msg.dx) || 0,
          dy: Number(msg.dy) || 0,
          dz: Number(msg.dz) || 0
        }, client.playerId);
        break;
      }


      case "voice": {
        if (!client.roomId) return;
        const room = rooms.get(client.roomId);
        if (!room) return;
        if (typeof msg.data !== "string" || msg.data.length === 0 || msg.data.length > 16384) return;
        const rawCodec = sanitizeStr(msg.codec || "opus", 16).toLowerCase();
        const codec = (rawCodec === "pcm16" || rawCodec === "opus") ? rawCodec : "opus";
        const sampleRate = clamp(msg.sampleRate ?? 16000, 8000, 48000);
        const channels = clamp(msg.channels ?? 1, 1, 2);
        const seq = clamp(msg.seq ?? 0, 0, 2147483647);
        broadcast(room, {
          type: "peer_voice",
          playerId: client.playerId,
          username: client.username,
          world: client.world,
          codec,
          sampleRate,
          channels,
          seq,
          data: msg.data
        }, client.playerId);
        break;
      }

      case "admin": {
        if (!client.roomId) return;
        const room = rooms.get(client.roomId);
        if (!room) return;
        const action = sanitizeStr(msg.action || "", 16);
        const target = sanitizeStr(msg.targetUsername || "", 32).toLowerCase();
        const reason = sanitizeStr(msg.reason || "", 96);
        if (!target || (action !== "kick" && action !== "ban")) return;
        for (const peer of room.clients.values()) {
          if (peer.username.toLowerCase().replace(/^@+/, "") === target.replace(/^@+/, "")) {
            sendJson(peer.ws, { type: "admin_action", action, by: client.username, reason });
          }
        }
        break;
      }

      case "leave": {
        leaveCurrentRoom(client);
        sendJson(ws, { type: "left" });
        break;
      }
    }
  });

  ws.on("close", () => leaveCurrentRoom(client));
  ws.on("error", () => leaveCurrentRoom(client));
});

const interval = setInterval(() => {
  for (const ws of wss.clients) {
    ws.ping();
  }
}, 25000);

wss.on("close", () => clearInterval(interval));

server.listen(PORT, "0.0.0.0", () => {
  console.log(`The OASIS VR Relay listening on port ${PORT}`);
});
