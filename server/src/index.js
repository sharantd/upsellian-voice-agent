import 'dotenv/config';
import express from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import vosk from 'vosk';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const SAMPLE_RATE = 16000;
const VAD_THRESHOLD = Number(process.env.VAD_THRESHOLD || 650);
const VAD_SILENCE_MS = Number(process.env.VAD_SILENCE_MS || 600);
const MAX_MEMORY_TURNS = 5;
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'llama3.1:8b';
const OLLAMA_ENDPOINT = process.env.OLLAMA_ENDPOINT || 'http://127.0.0.1:11434/api/chat';
const SYSTEM_PROMPT =
  'You are a concise real-time voice assistant. Keep responses under 2 short sentences unless asked for detail. Ask clarifying questions when useful.';

const MODEL_PATH = process.env.VOSK_MODEL_PATH || path.resolve(__dirname, '../models/vosk-model-small-en-us-0.15');
if (!vosk?.Model) {
  throw new Error('Vosk package failed to load. Please reinstall dependencies.');
}

if (!process.env.VOSK_LOG_LEVEL) {
  vosk.setLogLevel(-1);
}

const sttModel = new vosk.Model(MODEL_PATH);

const app = express();
app.use(express.static(path.resolve(__dirname, '../../client')));
app.get('/healthz', (_, res) => {
  res.json({ ok: true, model: MODEL_PATH, endpoint: OLLAMA_ENDPOINT, timestamp: Date.now() });
});

const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

class SessionState {
  constructor(ws) {
    this.ws = ws;
    this.recognizer = new vosk.Recognizer({ model: sttModel, sampleRate: SAMPLE_RATE });
    this.turnMemory = [];
    this.isUserSpeaking = false;
    this.lastSpeechAt = 0;
    this.pendingFinalTimer = null;
    this.abortController = null;
    this.textMode = false;
  }

  clearFinalTimer() {
    if (this.pendingFinalTimer) {
      clearTimeout(this.pendingFinalTimer);
      this.pendingFinalTimer = null;
    }
  }

  destroy() {
    this.clearFinalTimer();
    this.abortController?.abort();
    this.recognizer?.free();
  }
}

const sessions = new WeakMap();

function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function pcm16Base64ToBuffer(base64) {
  return Buffer.from(base64, 'base64');
}

function computeRms(pcmBuffer) {
  const samples = new Int16Array(pcmBuffer.buffer, pcmBuffer.byteOffset, Math.floor(pcmBuffer.byteLength / 2));
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const normalized = samples[i] / 32768;
    sum += normalized * normalized;
  }
  return Math.sqrt(sum / Math.max(samples.length, 1));
}

function upsertMemory(session, userText, assistantText) {
  session.turnMemory.push({ role: 'user', content: userText });
  session.turnMemory.push({ role: 'assistant', content: assistantText });
  if (session.turnMemory.length > MAX_MEMORY_TURNS * 2) {
    session.turnMemory = session.turnMemory.slice(-MAX_MEMORY_TURNS * 2);
  }
}

function buildMessages(session, userText) {
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    ...session.turnMemory,
    { role: 'user', content: userText }
  ];
}

async function runLlmStream(session, ws, userText) {
  if (session.abortController) {
    session.abortController.abort();
  }

  const abortController = new AbortController();
  session.abortController = abortController;

  const response = await fetch(OLLAMA_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      messages: buildMessages(session, userText),
      stream: true,
      options: { num_predict: 120 }
    }),
    signal: abortController.signal
  });

  if (!response.ok || !response.body) {
    throw new Error(`LLM stream failed: ${response.status}`);
  }

  send(ws, { type: 'assistant_start' });

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let raw = '';
  let finalText = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });

    const lines = raw.split('\n');
    raw = lines.pop() ?? '';

    for (const line of lines) {
      if (!line.trim()) continue;
      const chunk = JSON.parse(line);
      const token = chunk?.message?.content || '';
      if (token) {
        finalText += token;
        send(ws, { type: 'assistant_token', token });
      }
      if (chunk.done) {
        break;
      }
    }
  }

  send(ws, { type: 'assistant_end', text: finalText.trim() });
  upsertMemory(session, userText, finalText.trim());
}

async function handleFinalTranscript(session, ws, text) {
  const cleaned = text.trim();
  if (!cleaned) return;

  send(ws, { type: 'user_final', text: cleaned });

  try {
    await runLlmStream(session, ws, cleaned);
  } catch (error) {
    const aborted = error?.name === 'AbortError';
    if (!aborted) {
      console.error('LLM stream error', error);
      send(ws, { type: 'error', message: 'LLM request failed. Is Ollama running?' });
    }
  }
}

function handlePcmChunk(session, ws, base64) {
  const pcmBuffer = pcm16Base64ToBuffer(base64);
  const rms = computeRms(pcmBuffer);
  const loud = rms * 32768 > VAD_THRESHOLD;

  if (loud) {
    session.lastSpeechAt = Date.now();
    if (!session.isUserSpeaking) {
      session.isUserSpeaking = true;
      session.abortController?.abort();
      send(ws, { type: 'interrupt' });
    }
  }

  const accepted = session.recognizer.acceptWaveform(pcmBuffer);
  if (accepted) {
    const resultText = JSON.parse(session.recognizer.result()).text || '';
    if (resultText.trim()) {
      session.clearFinalTimer();
      handleFinalTranscript(session, ws, resultText).catch((err) => {
        console.error('handleFinalTranscript error', err);
      });
    }
  } else {
    const partialText = JSON.parse(session.recognizer.partialResult()).partial || '';
    if (partialText) {
      send(ws, { type: 'user_partial', text: partialText });
    }
  }

  session.clearFinalTimer();
  session.pendingFinalTimer = setTimeout(() => {
    const silentFor = Date.now() - session.lastSpeechAt;
    if (session.isUserSpeaking && silentFor >= VAD_SILENCE_MS) {
      session.isUserSpeaking = false;
      const finalResult = JSON.parse(session.recognizer.finalResult()).text || '';
      if (finalResult.trim()) {
        handleFinalTranscript(session, ws, finalResult).catch((err) => {
          console.error('Final transcript error', err);
        });
      }
      session.recognizer.free();
      session.recognizer = new vosk.Recognizer({ model: sttModel, sampleRate: SAMPLE_RATE });
    }
  }, VAD_SILENCE_MS + 50);
}

wss.on('connection', (ws) => {
  const session = new SessionState(ws);
  sessions.set(ws, session);
  send(ws, { type: 'ready', sampleRate: SAMPLE_RATE });

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      send(ws, { type: 'error', message: 'Invalid JSON payload.' });
      return;
    }

    if (msg.type === 'audio_chunk' && typeof msg.audio === 'string') {
      handlePcmChunk(session, ws, msg.audio);
      return;
    }

    if (msg.type === 'text_input' && typeof msg.text === 'string') {
      handleFinalTranscript(session, ws, msg.text).catch((err) => console.error(err));
      return;
    }

    if (msg.type === 'set_mode') {
      session.textMode = msg.mode === 'text';
      send(ws, { type: 'mode_ack', mode: session.textMode ? 'text' : 'voice' });
    }
  });

  ws.on('close', () => {
    session.destroy();
  });

  ws.on('error', (err) => {
    console.error('ws error', err);
    session.destroy();
  });
});

server.listen(PORT, () => {
  console.log(`Voice agent server listening on http://localhost:${PORT}`);
  console.log(`Vosk model path: ${MODEL_PATH}`);
  console.log(`LLM endpoint: ${OLLAMA_ENDPOINT}`);
});
