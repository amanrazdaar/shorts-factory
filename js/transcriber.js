// Local open-source English speech recognition using Transformers.js + Xenova/whisper-tiny.en
// Speech-safe design: verifies energy before inventing captions and filters common Whisper
// silence hallucinations (e.g., [BLANK_AUDIO], (music), "Thank you for watching.").

const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js';
const DEFAULT_MODEL = 'Xenova/whisper-tiny.en';

let cachedPipeline = null;
let loadedModelId = null;

const HALLUCINATION_PATTERNS = [
  /^\[.*\]$/,
  /^\(.*\)$/,
  /^♪+$/,
  /^(music|applause|laughter|silence|cheering|crowd|cheering and applause|blank audio)[.!?]*$/i,
  /^(thank you for watching|thanks for watching|subscribe|please subscribe)[.!?]*$/i,
  /^(you|the|uh|um|oh|ah)[.!?]*$/i
];

function isCleanSpeechLine(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length < 3) return false;
  if (!/[a-zA-Z]{2,}/.test(clean)) return false;
  for (const re of HALLUCINATION_PATTERNS) {
    if (re.test(clean)) return false;
  }
  return true;
}

/**
 * Simple RMS check to avoid hallucinating dialogue on silent/non-speech audio.
 */
function hasMeaningfulAudioEnergy(float32Audio) {
  if (!float32Audio || float32Audio.length < 1600) return false;
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < float32Audio.length; i += 8) {
    const s = float32Audio[i];
    sumSq += s * s;
    count++;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, count));
  return rms > 0.008;
}

/**
 * Decodes a Blob (WAV or video clip slice) into a 16 kHz mono Float32Array for Whisper.
 */
export async function blobToFloat32Audio16k(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const tempCtx = new Ctx();
  let decoded;
  try {
    decoded = await tempCtx.decodeAudioData(arrayBuffer);
  } finally {
    await tempCtx.close().catch(() => {});
  }

  const targetRate = 16000;
  const numFrames = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const offline = new OfflineCtx(1, numFrames, targetRate);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0);
  const mono = await offline.startRendering();
  return mono.getChannelData(0);
}

/**
 * Extracts a [startSec, endSec] slice of audio as 16 kHz mono Float32Array using Web Audio API.
 */
export async function extractClipAudioFromFile(file, startSec, endSec) {
  const arrayBuffer = await file.arrayBuffer();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer);
  } finally {
    await ctx.close().catch(() => {});
  }

  const s = Math.max(0, Math.min(decoded.duration, startSec));
  const e = Math.max(s + 0.5, Math.min(decoded.duration, endSec));
  const dur = e - s;
  const targetRate = 16000;
  const numFrames = Math.max(1, Math.ceil(dur * targetRate));

  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const offline = new OfflineCtx(1, numFrames, targetRate);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0, s, dur);
  const mono = await offline.startRendering();
  return mono.getChannelData(0);
}

/**
 * Checks if WebGPU is available on this Android Chrome device.
 */
export async function detectWebGPU() {
  try {
    if (!navigator.gpu) return false;
    const adapter = await navigator.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

/**
 * Runs Whisper Tiny EN locally in the browser and returns filtered, speech-safe caption cues.
 */
export async function transcribeAudio16k(float32Audio, {
  modelId = DEFAULT_MODEL,
  clipDuration = 28,
  onProgress
} = {}) {
  if (!hasMeaningfulAudioEnergy(float32Audio)) {
    return { text: '', cues: [], noSpeechReason: 'Audio level is too low/silent — no dialogue invented.' };
  }

  if (!cachedPipeline || loadedModelId !== modelId) {
    onProgress?.('Loading Transformers.js runtime...', 0.05);
    const { pipeline, env } = await import(/* @vite-ignore */ TRANSFORMERS_CDN);
    env.allowLocalModels = false;
    env.useBrowserCache = true;

    onProgress?.(`Downloading ${modelId} (cached after 1st run)...`, 0.12);
    cachedPipeline = await pipeline('automatic-speech-recognition', modelId, {
      device: 'wasm',
      dtype: 'q8',
      progress_callback: (info) => {
        if (info.status === 'progress' && info.total) {
          const pct = Math.min(0.82, 0.12 + (info.loaded / info.total) * 0.7);
          const mb = (info.loaded / 1048576).toFixed(1);
          const totalMb = (info.total / 1048576).toFixed(1);
          onProgress?.(`Downloading model ${mb}/${totalMb} MB`, pct);
        } else if (info.status === 'done') {
          onProgress?.('Initializing Whisper model...', 0.85);
        }
      }
    });
    loadedModelId = modelId;
  }

  onProgress?.('Transcribing English speech locally...', 0.9);
  const result = await cachedPipeline(float32Audio, {
    chunk_length_s: 20,
    stride_length_s: 4,
    return_timestamps: true
  });

  const cues = [];
  if (Array.isArray(result?.chunks) && result.chunks.length > 0) {
    for (const ch of result.chunks) {
      const text = String(ch.text || '').replace(/\s+/g, ' ').trim();
      if (!isCleanSpeechLine(text)) continue;
      const start = Math.max(0, Number(ch.timestamp?.[0] ?? 0));
      const rawEnd = ch.timestamp?.[1];
      const end = rawEnd != null ? Math.min(clipDuration, Number(rawEnd)) : Math.min(clipDuration, start + 2.4);
      // Avoid repeating identical hallucinated lines
      if (cues.length > 0 && cues[cues.length - 1].text.toLowerCase() === text.toLowerCase()) continue;
      cues.push({
        start: Number(start.toFixed(2)),
        end: Number(Math.max(start + 0.5, end).toFixed(2)),
        text,
        kind: 'speech'
      });
    }
  } else if (result?.text && isCleanSpeechLine(result.text)) {
    const words = result.text.trim().split(/\s+/);
    const step = clipDuration / Math.max(1, Math.ceil(words.length / 4));
    for (let i = 0; i < words.length; i += 4) {
      const s = (i / 4) * step;
      cues.push({
        start: Number(s.toFixed(2)),
        end: Number(Math.min(clipDuration, s + step).toFixed(2)),
        text: words.slice(i, i + 4).join(' '),
        kind: 'speech'
      });
    }
  }

  onProgress?.(cues.length ? 'Captions ready' : 'No clear speech detected', 1);
  return {
    text: cues.map((c) => c.text).join(' '),
    cues,
    noSpeechReason: cues.length ? null : 'No clear English speech detected — no dialogue invented.'
  };
}
