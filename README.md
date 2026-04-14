# Local Real-Time Voice Agent (Node + Browser)

Minimal production-style voice agent using:
- **WebSocket** streaming (browser ↔ server)
- **Vosk** for free/offline streaming STT
- **Ollama** for free/local LLM (OpenAI-compatible alternative can be wired in)
- **Web Speech API** as low-friction TTS fallback in browser

## Folder structure

```txt
.
├── client/
│   ├── index.html
│   ├── main.js
│   └── styles.css
├── server/
│   ├── package.json
│   └── src/
│       └── index.js
├── .gitignore
├── Dockerfile
├── package.json
└── README.md
```

## Features

- 16kHz mono PCM streaming from mic to server
- Basic energy-threshold VAD + silence timeout
- Streaming partial transcript updates
- Streaming LLM token responses
- Interruptions: user speech aborts current agent response
- Short-term memory of last 5 turns
- Toggle **Voice mode** / **Text mode**
- Resilient reconnect/error handling patterns

## Prerequisites

1. Node.js 20+
2. Install Ollama and pull a model (example):
   ```bash
   ollama pull llama3.1:8b
   ```
3. Download a Vosk model and unpack to:
   `server/models/vosk-model-small-en-us-0.15`

   Example model: https://alphacephei.com/vosk/models

## Run locally

```bash
npm install
npm run dev
```

Open: `http://localhost:3000`

## Environment variables (optional)

Create `.env` in repo root:

```bash
PORT=3000
VOSK_MODEL_PATH=./server/models/vosk-model-small-en-us-0.15
VAD_THRESHOLD=650
VAD_SILENCE_MS=600
OLLAMA_ENDPOINT=http://127.0.0.1:11434/api/chat
OLLAMA_MODEL=llama3.1:8b
```

## WebSocket message flow

### Client → Server
- `audio_chunk` `{ audio: base64_pcm16 }`
- `text_input` `{ text }`
- `set_mode` `{ mode: "voice" | "text" }`

### Server → Client
- `ready`, `mode_ack`
- `user_partial`, `user_final`
- `assistant_start`, `assistant_token`, `assistant_end`
- `interrupt`, `error`

## Notes on low latency

- Client downsamples mic frames to **16kHz** before sending.
- Vosk recognizer receives small frames continuously and emits partials.
- LLM endpoint is consumed as a stream and forwarded token-by-token.
- TTS uses browser speech synthesis as a free fallback with immediate playback.

## Optional Docker

Build and run:

```bash
docker build -t local-voice-agent .
docker run --rm -p 3000:3000 -e OLLAMA_ENDPOINT=http://host.docker.internal:11434/api/chat local-voice-agent
```

> Mount or bake a Vosk model path into the container for STT.
