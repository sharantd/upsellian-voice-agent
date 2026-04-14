const connectBtn = document.getElementById('connectBtn');
const micBtn = document.getElementById('micBtn');
const statusEl = document.getElementById('status');
const transcriptEl = document.getElementById('transcript');
const modeSelect = document.getElementById('modeSelect');
const textInput = document.getElementById('textInput');
const sendBtn = document.getElementById('sendBtn');

let ws;
let audioContext;
let mediaStream;
let processor;
let source;
let micActive = false;
let assistantBuffer = '';
let partialLine;
let speaking = false;

function logLine(role, text, className = '') {
  const line = document.createElement('div');
  line.className = `line ${role} ${className}`;
  line.textContent = `${role === 'user' ? 'You' : 'Agent'}: ${text}`;
  transcriptEl.appendChild(line);
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
  return line;
}

function updateStatus(text) {
  statusEl.textContent = text;
}

function connectWs() {
  return new Promise((resolve, reject) => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`);

    ws.onopen = () => {
      updateStatus('Connected');
      micBtn.disabled = false;
      modeSelect.disabled = false;
      textInput.disabled = false;
      sendBtn.disabled = false;
      resolve();
    };

    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      handleServerMessage(msg);
    };

    ws.onerror = () => {
      updateStatus('WebSocket error');
    };

    ws.onclose = () => {
      updateStatus('Disconnected. Reconnect to continue.');
      micBtn.disabled = true;
      modeSelect.disabled = true;
      textInput.disabled = true;
      sendBtn.disabled = true;
      stopMic();
    };

    setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        reject(new Error('Connection timeout'));
      }
    }, 5000);
  });
}

function downsampleTo16k(floatSamples, inputRate) {
  if (inputRate === 16000) {
    return floatSamples;
  }
  const ratio = inputRate / 16000;
  const newLength = Math.round(floatSamples.length / ratio);
  const output = new Float32Array(newLength);
  let offsetResult = 0;
  let offsetBuffer = 0;

  while (offsetResult < output.length) {
    const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
    let accum = 0;
    let count = 0;

    for (let i = offsetBuffer; i < nextOffsetBuffer && i < floatSamples.length; i += 1) {
      accum += floatSamples[i];
      count += 1;
    }

    output[offsetResult] = accum / count;
    offsetResult += 1;
    offsetBuffer = nextOffsetBuffer;
  }

  return output;
}

function floatTo16BitPCM(floatSamples) {
  const pcm = new Int16Array(floatSamples.length);
  for (let i = 0; i < floatSamples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, floatSamples[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return pcm;
}

function base64FromInt16(pcm) {
  const bytes = new Uint8Array(pcm.buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function startMic() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (micActive) return;

  mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  audioContext = new AudioContext();
  source = audioContext.createMediaStreamSource(mediaStream);
  processor = audioContext.createScriptProcessor(4096, 1, 1);

  processor.onaudioprocess = (event) => {
    if (!ws || ws.readyState !== WebSocket.OPEN || modeSelect.value === 'text') return;
    const inputData = event.inputBuffer.getChannelData(0);
    const downsampled = downsampleTo16k(inputData, audioContext.sampleRate);
    const pcm16 = floatTo16BitPCM(downsampled);
    ws.send(JSON.stringify({ type: 'audio_chunk', audio: base64FromInt16(pcm16) }));
  };

  source.connect(processor);
  processor.connect(audioContext.destination);
  micActive = true;
  micBtn.textContent = 'Stop Mic';
  updateStatus('Mic streaming (16kHz PCM)');
}

function stopMic() {
  micActive = false;
  micBtn.textContent = 'Start Mic';

  processor?.disconnect();
  source?.disconnect();
  processor = null;
  source = null;

  if (audioContext && audioContext.state !== 'closed') {
    audioContext.close();
  }
  audioContext = null;

  mediaStream?.getTracks().forEach((track) => track.stop());
  mediaStream = null;
}

function stopSpeechSynthesis() {
  window.speechSynthesis.cancel();
  speaking = false;
}

function speakText(text) {
  if (modeSelect.value === 'text') return;
  if (!('speechSynthesis' in window)) return;

  speaking = true;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = 1.03;
  utterance.pitch = 1;
  utterance.onend = () => {
    speaking = false;
  };
  window.speechSynthesis.speak(utterance);
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'ready':
      updateStatus(`Server ready (${msg.sampleRate} Hz)`);
      break;
    case 'user_partial':
      if (!partialLine) {
        partialLine = logLine('user', msg.text, 'partial');
      } else {
        partialLine.textContent = `You: ${msg.text}`;
      }
      break;
    case 'user_final':
      partialLine?.remove();
      partialLine = null;
      logLine('user', msg.text);
      break;
    case 'assistant_start':
      assistantBuffer = '';
      break;
    case 'assistant_token':
      assistantBuffer += msg.token;
      break;
    case 'assistant_end':
      if (assistantBuffer.trim()) {
        logLine('assistant', assistantBuffer.trim());
        speakText(assistantBuffer.trim());
      }
      assistantBuffer = '';
      break;
    case 'interrupt':
      if (speaking) {
        stopSpeechSynthesis();
      }
      break;
    case 'mode_ack':
      updateStatus(`Mode: ${msg.mode}`);
      break;
    case 'error':
      logLine('assistant', `Error: ${msg.message}`);
      break;
    default:
      break;
  }
}

connectBtn.addEventListener('click', async () => {
  try {
    await connectWs();
  } catch (error) {
    updateStatus(`Connect failed: ${error.message}`);
  }
});

micBtn.addEventListener('click', async () => {
  if (micActive) {
    stopMic();
    return;
  }

  try {
    await startMic();
  } catch (error) {
    updateStatus(`Mic error: ${error.message}`);
  }
});

modeSelect.addEventListener('change', () => {
  ws?.send(JSON.stringify({ type: 'set_mode', mode: modeSelect.value }));

  if (modeSelect.value === 'text') {
    stopMic();
    stopSpeechSynthesis();
  }
});

sendBtn.addEventListener('click', () => {
  const text = textInput.value.trim();
  if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;

  ws.send(JSON.stringify({ type: 'text_input', text }));
  textInput.value = '';
});

textInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    sendBtn.click();
  }
});
