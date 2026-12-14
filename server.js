const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.json());
app.use(express.static(__dirname, { index: false }));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

app.get('/', (req, res) => {
  const rootIndex = path.join(__dirname, 'index.html');
  const publicIndex = path.join(__dirname, 'public', 'index.html');
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  return res.sendFile(publicIndex);
});

app.post('/api/admin', (req, res) => {
  const adminPin = process.env.ADMIN_PIN || '3112';
  if (String(req.body?.pin) === String(adminPin)) {
    return res.json({ ok: true });
  }
  return res.status(401).json({ ok: false, error: 'Wrong PIN' });
});

const rooms = new Map();

function sendJson(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

wss.on('connection', (ws) => {
  ws.roomCode = null;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'create-room') {
      let code;
      do {
        code = String(Math.floor(1000 + Math.random() * 9000));
      } while (rooms.has(code));

      rooms.set(code, new Set([ws]));
      ws.roomCode = code;
      sendJson(ws, { type: 'room-created', code });
      return;
    }

    if (msg.type === 'join-room') {
      const code = String(msg.code || '').trim();
      const peers = rooms.get(code);
      if (!peers) {
        sendJson(ws, { type: 'error', message: 'Room nahi mila. Code dobara check karo.' });
        return;
      }
      if (peers.size >= 2) {
        sendJson(ws, { type: 'error', message: 'Room full hai (2/2).' });
        return;
      }

      peers.add(ws);
      ws.roomCode = code;
      sendJson(ws, { type: 'room-joined', code });

      for (const peer of peers) {
        if (peer !== ws) {
          sendJson(peer, { type: 'peer-joined' });
        }
      }
      return;
    }

    if (['offer', 'answer', 'ice-candidate'].includes(msg.type)) {
      const peers = rooms.get(ws.roomCode);
      if (!peers) return;
      for (const peer of peers) {
        if (peer !== ws) {
          sendJson(peer, msg);
        }
      }
      return;
    }

    if (msg.type === 'leave-room') {
      cleanupPeer(ws);
    }
  });

  ws.on('close', () => cleanupPeer(ws));
});

function cleanupPeer(ws) {
  const code = ws.roomCode;
  if (!code) return;
  const peers = rooms.get(code);
  if (peers) {
    peers.delete(ws);
    for (const peer of peers) {
      sendJson(peer, { type: 'peer-left' });
    }
    if (peers.size === 0) rooms.delete(code);
  }
  ws.roomCode = null;
}

const PORT = process.env.PORT || 10000;
server.listen(PORT, () => {
  console.log(`Instant Live Voice Changer running on port ${PORT}`);
});
