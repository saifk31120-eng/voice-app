const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.json({ limit: '15mb' }));
app.use(express.static(__dirname, { index: false }));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

app.get('/', (req, res) => {
  const publicIndex = path.join(__dirname, 'public', 'index.html');
  const rootIndex = path.join(__dirname, 'index.html');
  if (fs.existsSync(publicIndex)) return res.sendFile(publicIndex);
  return res.sendFile(rootIndex);
});

app.post('/api/admin', (req, res) => {
  const adminPin = process.env.ADMIN_PIN || '3112';
  if (String(req.body?.pin) === String(adminPin)) {
    return res.json({ ok: true });
  }
  return res.status(401).json({ ok: false, error: 'Wrong PIN' });
});

// Pure Gemini Native Audio Voice Conversion (Exact Gemini Live Voice Quality)
app.post('/api/convert', async (req, res) => {
  try {
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return res.status(500).json({ ok: false, error: 'GEMINI_API_KEY missing on Render' });
    }

    const { audioBase64, mimeType = 'audio/wav', voiceName = 'Aoede', tone = 'natural' } = req.body || {};
    if (!audioBase64) {
      return res.status(400).json({ ok: false, error: 'Empty audio' });
    }

    const toneGuide = {
      natural: 'natural, warm, realistic conversational tone',
      soft: 'soft, gentle, sweet low-volume tone',
      confident: 'clear, confident, expressive tone',
      energetic: 'bright, lively, energetic tone',
      whisper: 'soft, close-mic whispery tone'
    }[tone] || 'natural, warm, realistic conversational tone';

    const buildPayload = (withThinkingConfig) => {
      const generationConfig = {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName
            }
          }
        }
      };
      if (withThinkingConfig) {
        generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }

      return {
        systemInstruction: {
          parts: [{
            text: `You are an invisible real-time voice dubber. Listen carefully to the user's audio and speak back the EXACT same words in the EXACT same language (Hindi, Hinglish, or English) using a ${toneGuide}. Do NOT answer questions, do NOT reply to the user, do NOT add greetings, filler words, or explanations. Only repeat verbatim what the user said.`
          }]
        },
        contents: [{
          role: 'user',
          parts: [
            { inlineData: { mimeType, data: audioBase64 } },
            { text: 'Repeat the exact words spoken in this audio verbatim in the same language.' }
          ]
        }],
        generationConfig
      };
    };

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;

    let response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPayload(true))
    });

    if (!response.ok && response.status === 400) {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildPayload(false))
      });
    }

    const data = await response.json();
    if (!response.ok) {
      const errMsg = data?.error?.message || `Gemini API Error (${response.status})`;
      return res.status(response.status).json({ ok: false, error: errMsg });
    }

    const parts = data?.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find((p) => p.inlineData && p.inlineData.data);

    if (!audioPart) {
      return res.status(502).json({ ok: false, error: 'No audio returned by Gemini' });
    }

    return res.json({
      ok: true,
      audioBase64: audioPart.inlineData.data,
      mimeType: audioPart.inlineData.mimeType || 'audio/pcm;rate=24000'
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Server error' });
  }
});

// 1-on-1 Live WebRTC Call Signaling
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
  console.log(`Gemini AI Voice Call running on port ${PORT}`);
});
