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

// 1-Click Sample Voice Preview
app.post('/api/test-tts', async (req, res) => {
  try {
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return res.status(500).json({ ok: false, error: 'GEMINI_API_KEY missing on Render' });
    }
    const {
      text = 'Hello, ab meri aawaz bilkul natural aur live sunai degi.',
      voiceName = 'Aoede',
      tone = 'natural'
    } = req.body || {};

    const toneGuide = {
      natural: 'natural, warm, realistic young woman conversational tone',
      soft: 'soft, gentle, sweet low-volume tone',
      confident: 'clear, confident, expressive tone',
      energetic: 'bright, lively, energetic tone',
      whisper: 'soft, close-mic whispery tone'
    }[tone] || 'natural, warm, realistic young woman conversational tone';

    const ttsModels = ['gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts'];
    let lastErr = 'TTS failed';

    for (const model of ttsModels) {
      const ttsUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const ttsRes = await fetch(ttsUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            role: 'user',
            parts: [{ text: `Speak naturally in a ${toneGuide}: ${text}` }]
          }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName }
              }
            }
          }
        })
      });

      const ttsData = await ttsRes.json();
      if (ttsRes.ok) {
        const parts = ttsData?.candidates?.[0]?.content?.parts || [];
        const audioPart = parts.find((p) => p.inlineData && p.inlineData.data);
        if (audioPart) {
          return res.json({
            ok: true,
            audioBase64: audioPart.inlineData.data,
            mimeType: audioPart.inlineData.mimeType || 'audio/L16;codec=pcm;rate=24000'
          });
        }
      } else {
        lastErr = ttsData?.error?.message || `TTS Error (${ttsRes.status})`;
      }
    }

    return res.status(502).json({ ok: false, error: lastErr });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Server error' });
  }
});

// Direct Gemini Multimodal Live Audio-to-Audio Stream Proxy
const LIVE_MODELS = [
  'models/gemini-2.5-flash-native-audio-latest',
  'models/gemini-2.5-flash-native-audio-preview-12-2025',
  'models/gemini-2.5-flash-native-audio-preview-09-2025',
  'models/gemini-live-2.5-flash-preview',
  'models/gemini-2.0-flash-live-001',
  'models/gemini-2.0-flash-exp'
];

function startGeminiLiveSession(clientWs, voiceName, tone, modelIndex = 0) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    sendJson(clientWs, { type: 'live-error', message: 'GEMINI_API_KEY missing on Render' });
    return;
  }

  closeGeminiSession(clientWs);

  if (modelIndex >= LIVE_MODELS.length) {
    sendJson(clientWs, { type: 'live-error', message: 'Live model connect nahi ho paya' });
    return;
  }

  const model = LIVE_MODELS[modelIndex];
  const toneGuide = {
    natural: 'natural, warm, realistic young woman conversational tone',
    soft: 'soft, gentle, sweet intimate tone',
    confident: 'clear, confident, expressive tone',
    energetic: 'bright, lively, playful tone',
    whisper: 'soft, close-mic whispery tone'
  }[tone] || 'natural, warm, realistic young woman conversational tone';

  const geminiUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey)}`;
  const gWs = new WebSocket(geminiUrl);

  clientWs.geminiWs = gWs;
  clientWs.geminiReady = false;

  gWs.on('open', () => {
    const setupMsg = {
      setup: {
        model,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: voiceName || 'Aoede'
              }
            }
          }
        },
        systemInstruction: {
          parts: [{
            text: `ROLE: Invisible real-time voice repeater on a phone call. TASK: Repeat ONLY the exact words spoken by the user in the exact same language (Hindi, Hinglish, or English). Match their natural human emotion, laughter, and flow using a ${toneGuide}. STRICT RULES: 1) NEVER answer questions. 2) NEVER reply conversationally or add greetings/extra words. 3) Output ONLY the user's exact words verbatim.`
          }]
        }
      }
    };
    gWs.send(JSON.stringify(setupMsg));
  });

  gWs.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }

    if (data.setupComplete) {
      clientWs.geminiReady = true;
      sendJson(clientWs, { type: 'live-ready', model });
      return;
    }

    const parts = data?.serverContent?.modelTurn?.parts || [];
    for (const part of parts) {
      if (part.inlineData && part.inlineData.data) {
        sendJson(clientWs, {
          type: 'live-audio',
          audioBase64: part.inlineData.data,
          mimeType: part.inlineData.mimeType || 'audio/pcm;rate=24000'
        });
      }
    }

    if (data?.serverContent?.turnComplete) {
      sendJson(clientWs, { type: 'live-turn-complete' });
    }
  });

  gWs.on('close', (code, reason) => {
    if (clientWs.geminiWs !== gWs) return;
    const wasReady = clientWs.geminiReady;
    clientWs.geminiWs = null;
    clientWs.geminiReady = false;

    if (!wasReady && modelIndex + 1 < LIVE_MODELS.length) {
      startGeminiLiveSession(clientWs, voiceName, tone, modelIndex + 1);
      return;
    }

    const reasonText = reason ? reason.toString('utf8') : '';
    sendJson(clientWs, {
      type: 'live-closed',
      message: reasonText || `Stream closed (${code})`
    });
  });

  gWs.on('error', () => {});
}

function closeGeminiSession(clientWs) {
  if (clientWs.geminiWs) {
    const old = clientWs.geminiWs;
    clientWs.geminiWs = null;
    clientWs.geminiReady = false;
    try { old.close(); } catch {}
  }
}

// 1-on-1 Live WebRTC Call Signaling + Gemini Live Audio Stream
const rooms = new Map();

function sendJson(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

wss.on('connection', (ws) => {
  ws.roomCode = null;
  ws.geminiWs = null;
  ws.geminiReady = false;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }

    if (msg.type === 'start-live') {
      startGeminiLiveSession(ws, msg.voiceName || 'Aoede', msg.tone || 'natural', 0);
      return;
    }

    if (msg.type === 'stop-live') {
      closeGeminiSession(ws);
      return;
    }

    if (msg.type === 'audio-chunk') {
      if (ws.geminiWs && ws.geminiWs.readyState === WebSocket.OPEN && ws.geminiReady && msg.data) {
        ws.geminiWs.send(JSON.stringify({
          realtimeInput: {
            mediaChunks: [{
              mimeType: 'audio/pcm;rate=16000',
              data: msg.data
            }]
          }
        }));
      }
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

  ws.on('close', () => {
    closeGeminiSession(ws);
    cleanupPeer(ws);
  });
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
  console.log(`Gemini Real-Time Live Voice Call running on port ${PORT}`);
});
