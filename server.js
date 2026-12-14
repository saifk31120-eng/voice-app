import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { GoogleGenAI } from '@google/genai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PIN = String(process.env.ADMIN_PIN || '3112');
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();

const FREE_SESSION_MS = 3 * 60 * 1000;
const API_TIMEOUT_MS = 25 * 1000;
const HEARTBEAT_MS = 25 * 1000;

const STT_MODEL = 'gemini-2.5-flash';
const TTS_MODEL = 'gemini-2.5-flash-preview-tts';

// ---------------------------------------------------------------------------
// Gemini client (AQ.* keys are Vertex AI express-mode keys)
// ---------------------------------------------------------------------------
let ai = null;
if (GEMINI_API_KEY) {
  ai = GEMINI_API_KEY.startsWith('AQ.')
    ? new GoogleGenAI({ vertexai: true, apiKey: GEMINI_API_KEY })
    : new GoogleGenAI({ apiKey: GEMINI_API_KEY });
} else {
  console.warn('[warn] GEMINI_API_KEY is not set. /api/convert-voice will return 503.');
}

// ---------------------------------------------------------------------------
// Voice + tone configuration
// ---------------------------------------------------------------------------
const VOICES = {
  girl: ['Aoede', 'Kore', 'Leda', 'Zephyr', 'Despina', 'Callirrhoe', 'Autonoe', 'Erinome'],
  boy: ['Puck', 'Zubenelgenubi', 'Achird', 'Sadachbia', 'Fenrir'],
  man: ['Algenib', 'Charon', 'Orus', 'Algieba', 'Alnilam']
};
const ALL_VOICES = new Set(Object.values(VOICES).flat());

const CATEGORY_DIRECTION = {
  girl: 'a real young Indian woman in her twenties',
  boy: 'a young, energetic Indian guy in his late teens or early twenties',
  man: 'a mature Indian man with a deep, heavy, grounded voice'
};

const TONE_DIRECTION = {
  natural: 'relaxed and everyday natural, like chatting with a close friend',
  soft: 'soft, gentle and slightly intimate, a little shy',
  confident: 'confident, steady and assured, with calm authority',
  energetic: 'bright, lively and upbeat, full of energy',
  whisper: 'a quiet, close-to-the-mic whisper, hushed but still clearly understandable'
};

const PACE_DIRECTION = {
  slow: 'at a slow, unhurried pace',
  normal: 'at a normal conversational pace',
  fast: 'at a quick, flowing pace'
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms / 1000}s`);
      err.code = 'TIMEOUT';
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function stripCodecs(mimeType) {
  return (mimeType || 'audio/webm').split(';')[0].trim() || 'audio/webm';
}

function parseJsonSafe(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(s);
  } catch {
    const first = s.indexOf('{');
    const last = s.lastIndexOf('}');
    if (first !== -1 && last > first) {
      try {
        return JSON.parse(s.slice(first, last + 1));
      } catch {
        /* fall through */
      }
    }
  }
  return null;
}

function pcmToWav(pcm, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function friendlyError(err) {
  const msg = String(err?.message || err || 'Unknown error');
  const status = err?.status || err?.code;
  if (err?.code === 'TIMEOUT') return { http: 504, error: 'The AI took too long to respond. Please try again.' };
  if (status === 403 || /permission|api key|forbidden/i.test(msg)) return { http: 502, error: 'AI service rejected the API key (403). Check GEMINI_API_KEY.' };
  if (status === 404 || /not found/i.test(msg)) return { http: 502, error: 'AI model not found (404). The model may be unavailable for this key.' };
  if (status === 429 || /quota|rate/i.test(msg)) return { http: 429, error: 'AI rate limit reached. Wait a few seconds and try again.' };
  if (status === 400) return { http: 502, error: 'AI rejected the audio (400). Try recording again.' };
  return { http: 500, error: 'Voice conversion failed. Please try again.' };
}

// ---------------------------------------------------------------------------
// Gemini pipeline
// ---------------------------------------------------------------------------
const STT_INSTRUCTION = `You are a verbatim speech transcriber for phone-call audio. The speaker may use Hindi, English, or Hinglish.

Return ONLY a JSON object with exactly these keys:
{"text": string, "emotion": string, "pace": "slow" | "normal" | "fast"}

Rules for "text":
- Write exactly what was spoken, word for word. Hindi words go in Roman (Hinglish) script as the speaker would casually type them.
- Keep natural spoken punctuation. Use "..." for pauses.
- Keep casual fillers exactly as spoken (haan, arey, umm, achha, yaar, hmm).
- NEVER answer the speaker, translate, formalize, correct, or rewrite slang. You are a transcriber, not an assistant.

Rules for "emotion": a short phrase describing the speaker's real delivery, for example "casual warm phone chat", "slightly laughing and playful", "soft and shy", "excited", "serious".

Rules for "pace": one of slow, normal, fast.

If the audio is silent or only background noise, return {"text": ""}.`;

async function transcribe(audioBase64, mimeType) {
  const response = await withTimeout(
    ai.models.generateContent({
      model: STT_MODEL,
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType, data: audioBase64 } },
            { text: 'Transcribe this audio now. Reply with the JSON object only.' }
          ]
        }
      ],
      config: {
        systemInstruction: STT_INSTRUCTION,
        responseMimeType: 'application/json',
        temperature: 0
      }
    }),
    API_TIMEOUT_MS,
    'Speech recognition'
  );

  const parsed = parseJsonSafe(response?.text);
  if (!parsed || typeof parsed.text !== 'string') return { text: '', emotion: '', pace: 'normal' };
  const pace = ['slow', 'normal', 'fast'].includes(parsed.pace) ? parsed.pace : 'normal';
  return {
    text: parsed.text.trim(),
    emotion: typeof parsed.emotion === 'string' ? parsed.emotion.trim().slice(0, 120) : '',
    pace
  };
}

function buildTtsPrompt({ text, emotion, pace, voiceCategory, toneStyle }) {
  const who = CATEGORY_DIRECTION[voiceCategory] || CATEGORY_DIRECTION.girl;
  const tone = TONE_DIRECTION[toneStyle] || TONE_DIRECTION.natural;
  const speed = PACE_DIRECTION[pace] || PACE_DIRECTION.normal;
  const feel = emotion ? `The original speaker's mood was: ${emotion}. Carry that feeling through.` : '';

  // Direction and transcript are clearly separated. Only the transcript is spoken.
  return [
    `Act as ${who} talking on a real phone call with someone they know.`,
    `Delivery: ${tone}, ${speed}. ${feel}`,
    'Sound completely human and unscripted: audible but subtle breathing, tiny micro-pauses between phrases, warmth in the voice, and authentic Indian Hinglish intonation.',
    'Never sound robotic, flat, or like a newsreader or announcer.',
    'Speak ONLY the words under TRANSCRIPT. Do not read these directions, labels, or the mood aloud.',
    '',
    'TRANSCRIPT:',
    text
  ].join('\n');
}

async function synthesize({ text, emotion, pace, voiceName, voiceCategory, toneStyle }) {
  const response = await withTimeout(
    ai.models.generateContent({
      model: TTS_MODEL,
      contents: [{ role: 'user', parts: [{ text: buildTtsPrompt({ text, emotion, pace, voiceCategory, toneStyle }) }] }],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName } }
        }
      }
    }),
    API_TIMEOUT_MS,
    'Voice synthesis'
  );

  const part = response?.candidates?.[0]?.content?.parts?.find((p) => p?.inlineData?.data);
  if (!part) {
    const err = new Error('No audio returned from TTS');
    err.code = 'NO_AUDIO';
    throw err;
  }

  const outMime = String(part.inlineData.mimeType || '').toLowerCase();
  let buf = Buffer.from(part.inlineData.data, 'base64');

  if (!outMime || outMime.includes('l16') || outMime.includes('pcm') || outMime.includes('raw')) {
    const rateMatch = outMime.match(/rate=(\d+)/);
    const rate = rateMatch ? Number(rateMatch[1]) : 24000;
    buf = pcmToWav(buf, rate, 1, 16);
    return { audioBase64: buf.toString('base64'), mimeType: 'audio/wav' };
  }
  return { audioBase64: buf.toString('base64'), mimeType: outMime.split(';')[0] };
}

// ---------------------------------------------------------------------------
// Free session tracking (public users get 3 minutes from first conversion)
// ---------------------------------------------------------------------------
const sessions = new Map(); // sessionId -> firstSeenMs

function checkFreeSession(sessionId) {
  const id = String(sessionId || 'anonymous').slice(0, 80);
  const now = Date.now();
  if (!sessions.has(id)) sessions.set(id, now);
  const elapsed = now - sessions.get(id);
  return { allowed: elapsed <= FREE_SESSION_MS, remainingMs: Math.max(0, FREE_SESSION_MS - elapsed) };
}

setInterval(() => {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [id, t] of sessions) if (t < cutoff) sessions.delete(id);
}, 60 * 60 * 1000).unref();

// ---------------------------------------------------------------------------
// Express
// ---------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

app.post('/api/verify-pin', (req, res) => {
  const ok = String(req.body?.pin ?? '') === ADMIN_PIN;
  res.status(ok ? 200 : 401).json({ valid: ok });
});

app.post('/api/convert-voice', async (req, res) => {
  try {
    const { audioBase64, mimeType, voiceName, voiceCategory, toneStyle, pin, sessionId } = req.body || {};

    if (!ai) return res.status(503).json({ error: 'Server is missing GEMINI_API_KEY.' });
    if (!audioBase64 || typeof audioBase64 !== 'string') return res.status(400).json({ error: 'No audio received.' });
    if (!ALL_VOICES.has(voiceName)) return res.status(400).json({ error: 'Unknown voice selected.' });

    const category = Object.keys(VOICES).includes(voiceCategory)
      ? voiceCategory
      : Object.keys(VOICES).find((k) => VOICES[k].includes(voiceName));
    const tone = Object.keys(TONE_DIRECTION).includes(toneStyle) ? toneStyle : 'natural';

    const isAdmin = String(pin ?? '') === ADMIN_PIN;
    let remainingMs = null;
    if (!isAdmin) {
      const s = checkFreeSession(sessionId);
      if (!s.allowed) {
        return res.status(403).json({
          error: 'Your free 3-minute session has ended. Enter the admin PIN to continue.',
          code: 'FREE_LIMIT'
        });
      }
      remainingMs = s.remainingMs;
    }

    const cleanMime = stripCodecs(mimeType);

    const heard = await transcribe(audioBase64, cleanMime);
    if (!heard.text) return res.json({ empty: true, text: '', remainingMs });

    const speech = await synthesize({
      text: heard.text,
      emotion: heard.emotion,
      pace: heard.pace,
      voiceName,
      voiceCategory: category,
      toneStyle: tone
    });

    res.json({
      audioBase64: speech.audioBase64,
      mimeType: speech.mimeType,
      text: heard.text,
      emotion: heard.emotion,
      pace: heard.pace,
      remainingMs
    });
  } catch (err) {
    console.error('[convert-voice]', err?.status || err?.code || '', err?.message || err);
    const f = friendlyError(err);
    if (!res.headersSent) res.status(f.http).json({ error: f.error });
  }
});

app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Recording is too long. Keep it under a minute.' });
  console.error('[express]', err?.message || err);
  res.status(500).json({ error: 'Unexpected server error.' });
});

// ---------------------------------------------------------------------------
// WebSocket: private call rooms
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 30 * 1024 * 1024 });
const rooms = new Map(); // roomId -> Set<ws>

function safeSend(ws, obj) {
  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (e) {
      console.error('[ws send]', e.message);
    }
  }
}

function broadcastCount(roomId) {
  const set = rooms.get(roomId);
  if (!set) return;
  for (const c of set) safeSend(c, { type: 'peers', count: set.size, room: roomId });
}

wss.on('connection', (ws, req) => {
  let roomId = '';
  try {
    const url = new URL(req.url, 'http://localhost');
    roomId = (url.searchParams.get('room') || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 24);
  } catch {
    /* ignore */
  }
  if (!roomId) {
    safeSend(ws, { type: 'error', error: 'Missing room code.' });
    return ws.close(1008, 'room required');
  }

  if (!rooms.has(roomId)) rooms.set(roomId, new Set());
  const set = rooms.get(roomId);
  if (set.size >= 2) {
    safeSend(ws, { type: 'error', error: 'This room is full (2 people max).' });
    return ws.close(1008, 'room full');
  }

  set.add(ws);
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  safeSend(ws, { type: 'joined', room: roomId });
  broadcastCount(roomId);

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg?.type === 'ping') return safeSend(ws, { type: 'pong' });
    if (msg?.type !== 'audio' && msg?.type !== 'status') return;

    for (const peer of set) {
      if (peer !== ws) safeSend(peer, msg.type === 'audio'
        ? { type: 'audio', audioBase64: msg.audioBase64, mimeType: msg.mimeType, text: msg.text }
        : { type: 'status', status: msg.status === 'speaking' || msg.status === 'processing' ? msg.status : 'idle' });
    }
  });

  ws.on('close', () => {
    set.delete(ws);
    if (set.size === 0) rooms.delete(roomId);
    else broadcastCount(roomId);
  });
  ws.on('error', (e) => console.error('[ws]', e.message));
});

// 25s ping/pong heartbeat so mobile networks and Render never silently drop sockets
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      /* ignore */
    }
  }
}, HEARTBEAT_MS);
wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`AI Voice Changer running on port ${PORT}`);
});

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
