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

async function synthesizeGeminiSpeech(apiKey, text, voiceName, tone) {
  const toneGuide = {
    natural: 'natural, warm, realistic conversational tone',
    soft: 'soft, gentle, sweet low-volume tone',
    confident: 'clear, confident, expressive tone',
    energetic: 'bright, lively, energetic tone',
    whisper: 'soft, close-mic whispery tone'
  }[tone] || 'natural, warm, realistic conversational tone';

  const models = ['gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts'];
  let lastError = 'TTS failed';

  for (const model of models) {
    const ttsUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const ttsRes = await fetch(ttsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [{ text: `Say the following verbatim in a ${toneGuide}: ${text}` }]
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
        return {
          ok: true,
          audioBase64: audioPart.inlineData.data,
          mimeType: audioPart.inlineData.mimeType || 'audio/L16;codec=pcm;rate=24000'
        };
      }
    } else {
      lastError = ttsData?.error?.message || `TTS Error (${ttsRes.status})`;
    }
  }

  return { ok: false, error: lastError };
}

// 1-Click Voice Preview Endpoint
app.post('/api/test-tts', async (req, res) => {
  try {
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return res.status(500).json({ ok: false, error: 'GEMINI_API_KEY missing on Render' });
    }
    const {
      text = 'Hello, ab meri aawaz bilkul saaf aur asli ladki jaisi sunai degi.',
      voiceName = 'Aoede',
      tone = 'natural'
    } = req.body || {};

    const result = await synthesizeGeminiSpeech(apiKey, text, voiceName, tone);
    if (!result.ok) return res.status(502).json(result);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message || 'Server error' });
  }
});

// Hands-Free Speech -> Gemini Studio Voice Conversion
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

    // Step 1: Fast exact transcription
    const sttUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
    const sttRes = await fetch(sttUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [
            { inlineData: { mimeType, data: audioBase64 } },
            { text: 'Transcribe the exact spoken words verbatim in the original language (Hindi, Hinglish, or English). Output ONLY the spoken words with no extra text. If there is only noise or silence, output SILENCE.' }
          ]
        }],
        generationConfig: {
          thinkingConfig: { thinkingBudget: 0 }
        }
      })
    });

    const sttData = await sttRes.json();
    if (!sttRes.ok) {
      return res.status(sttRes.status).json({
        ok: false,
        error: sttData?.error?.message || `STT Error (${sttRes.status})`
      });
    }

    const transcript = (sttData?.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || '')
      .join(' ')
      .trim();

    if (!transcript || transcript.toUpperCase() === 'SILENCE') {
      return res.status(200).json({ ok: false, silent: true, error: 'Koi word nahi pakda gaya, thoda paas se bolo' });
    }

    // Step 2: Speak exact words in Gemini Studio Voice
    const ttsResult = await synthesizeGeminiSpeech(apiKey, transcript, voiceName, tone);
    if (!ttsResult.ok) {
      return res.status(502).json(ttsResult);
    }

    return res.json({
      ok: true,
      transcript,
      audioBase64: ttsResult.audioBase64,
      mimeType: ttsResult.mimeType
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
  console.log(`Gemini Studio Voice Call running on port ${PORT}`);
});
