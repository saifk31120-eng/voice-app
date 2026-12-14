// Live check: emotion-aware JSON STT + hyper-natural TTS for one Girls, one Boys, one Men voice.
// Usage: npm run verify
import 'dotenv/config';
import { GoogleGenAI } from '@google/genai';

const key = (process.env.GEMINI_API_KEY || '').trim();
if (!key) {
  console.error('GEMINI_API_KEY is missing from .env');
  process.exit(1);
}
const ai = key.startsWith('AQ.') ? new GoogleGenAI({ vertexai: true, apiKey: key }) : new GoogleGenAI({ apiKey: key });

const TESTS = [
  { category: 'girl', voice: 'Aoede', text: 'Haan yaar... main bas ghar pahunch rahi hoon, tum bolo kya chal raha hai?' },
  { category: 'boy', voice: 'Puck', text: 'Arey bhai, kal ka match dekha? Maza aa gaya yaar!' },
  { category: 'man', voice: 'Charon', text: 'Achha... theek hai, main kal subah tak bata deta hoon.' }
];

const who = { girl: 'a real young Indian woman', boy: 'a young energetic Indian guy', man: 'a mature Indian man with a deep heavy voice' };
let failed = 0;

// 1) STT: synthesize a short clip first, then transcribe it back as JSON
for (const t of TESTS) {
  const label = `${t.category}/${t.voice}`;
  try {
    const tts = await ai.models.generateContent({
      model: 'gemini-2.5-flash-preview-tts',
      contents: [{ role: 'user', parts: [{ text: `Act as ${who[t.category]} on a casual phone call, warm and human, with subtle breathing and micro-pauses. Speak ONLY the words under TRANSCRIPT.\n\nTRANSCRIPT:\n${t.text}` }] }],
      config: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: t.voice } } } }
    });
    const part = tts.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    if (!part) throw new Error('TTS returned no audio');
    console.log(`TTS  OK  ${label}  (${part.inlineData.mimeType}, ${Math.round(part.inlineData.data.length * 0.75 / 1024)} KB)`);

    // STT needs a container Gemini accepts, so wrap raw PCM as WAV
    const pcm = Buffer.from(part.inlineData.data, 'base64');
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
    h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(24000, 24);
    h.writeUInt32LE(48000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
    const wav = Buffer.concat([h, pcm]).toString('base64');

    const stt = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: wav } }, { text: 'Transcribe verbatim. Reply JSON only: {"text": string, "emotion": string, "pace": "slow"|"normal"|"fast"}' }] }],
      config: { responseMimeType: 'application/json', temperature: 0 }
    });
    const parsed = JSON.parse(String(stt.text).replace(/^```(?:json)?\s*|\s*```$/g, ''));
    console.log(`STT  OK  ${label}  ->`, JSON.stringify(parsed));
  } catch (e) {
    failed++;
    console.error(`FAIL     ${label}  status=${e.status || e.code || '?'}  ${e.message}`);
  }
}

console.log(failed ? `\n${failed} check(s) failed.` : '\nAll live checks passed.');
process.exit(failed ? 1 : 0);
