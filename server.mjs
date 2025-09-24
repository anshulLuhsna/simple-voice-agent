import 'dotenv/config';
import express from 'express';
import { WebSocketServer } from 'ws';
import Groq, { toFile } from 'groq-sdk';

const PORT = process.env.PORT ?? 3000;

// --- tiny static server for index.html ---
const app = express();
app.use(express.static('public'));
const httpServer = app.listen(PORT, () =>
  console.log(`http://localhost:${PORT}  (open this)`),
);

// --- WebSocket bridge ---
const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

wss.on('connection', (ws) => {
  ws.on('message', async (data, isBinary) => {
    try {
      if (isBinary) return; // we send JSON only from client here

      const msg = JSON.parse(data.toString());
      if (msg.type !== 'user_audio') return;

      // 1) base64 -> Buffer -> File for Groq STT
      const audioBuf = Buffer.from(msg.base64, 'base64');
      const wavFile = await toFile(audioBuf, 'user.wav'); // ensure extension

      // 2) STT (Whisper on Groq)
      const stt = await groq.audio.transcriptions.create({
        model: 'whisper-large-v3-turbo', // fast Whisper on Groq
        file: wavFile,
        response_format: 'json', // returns { text }
        language: 'en'
      });
      const transcript = stt.text?.trim() ?? '';
      ws.send(JSON.stringify({ type: 'transcript', text: transcript }));

      // 3) LLM (Groq chat)
      const chat = await groq.chat.completions.create({
        model: 'llama-3.3-70b-versatile',
        temperature: 0.3,
        messages: [
          { role: 'system', content: 'You are a concise, friendly voice assistant.' },
          { role: 'user', content: transcript || '(no speech detected)' }
        ]
      });
      const reply = chat.choices?.[0]?.message?.content?.trim() || 'I am here.';
      ws.send(JSON.stringify({ type: 'assistant_text', text: reply }));

      // 4) TTS (Cartesia Bytes → WAV)
      const ttsRes = await fetch('https://api.cartesia.ai/tts/bytes', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.CARTESIA_API_KEY}`,
          'Cartesia-Version': '2025-04-16',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model_id: 'sonic-2',
          transcript: reply,
          voice: {
            mode: 'id',
            id: process.env.CARTESIA_VOICE_ID
          },
          language: 'en',
          output_format: {
            container: 'wav',
            encoding: 'pcm_s16le',
            sample_rate: 24000
          }
        })
      });

      if (!ttsRes.ok) {
        const errText = await ttsRes.text();
        throw new Error(`Cartesia TTS failed: ${ttsRes.status} ${errText}`);
      }

      const audioArrayBuf = await ttsRes.arrayBuffer();
      // Send audio bytes as a binary WS message
      ws.send(Buffer.from(audioArrayBuf), { binary: true });
    } catch (err) {
      console.error(err);
      ws.send(JSON.stringify({ type: 'error', error: String(err) }));
    }
  });
});
