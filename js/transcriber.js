// Local open-source English speech recognition using Transformers.js + Xenova/whisper-tiny.en
// Downloads ~40 MB quantized ONNX model ONCE and caches it in the browser Cache API.
// Processes ONLY the selected 25–30s clip at 16 kHz mono to stay safe on Android Chrome RAM.

const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js';
const DEFAULT_MODEL = 'Xenova/whisper-tiny.en';

let cachedPipeline = null;
let loadedModelId = null;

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
 * Checks if WebGPU is available on this Android Chrome device for accelerated inference.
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
 * Runs Whisper Tiny EN locally in the browser and returns timestamped caption cues.
 */
export async function transcribeAudio16k(float32Audio, {
  modelId = DEFAULT_MODEL,
  clipDuration = 28,
  onProgress
} = {}) {
  if (!float32Audio || float32Audio.length < 1600) {
    throw new Error('Audio clip is too short or silent to transcribe.');
  }

  if (!cachedPipeline || loadedModelId !== modelId) {
    onProgress?.('Loading Transformers.js runtime...', 0.05);
    const { pipeline, env } = await import(/* @vite-ignore */ TRANSFORMERS_CDN);
    env.allowLocalModels = false;
    env.useBrowserCache = true;

    const hasGpu = await detectWebGPU();
    // On Android Chrome, WASM q8 is often more stable across Adreno/Mali GPUs; use WebGPU only if fp32 shader ready
    const device = hasGpu ? 'wasm' : 'wasm';
    onProgress?.(`Downloading ${modelId} (cached after 1st run)...`, 0.12);

    cachedPipeline = await pipeline('automatic-speech-recognition', modelId, {
      device,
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
      const text = String(ch.text || '').trim();
      if (!text) continue;
      const start = Math.max(0, Number(ch.timestamp?.[0] ?? 0));
      const rawEnd = ch.timestamp?.[1];
      const end = rawEnd != null ? Math.min(clipDuration, Number(rawEnd)) : Math.min(clipDuration, start + 2.5);
      cues.push({
        start: Number(start.toFixed(2)),
        end: Number(Math.max(start + 0.5, end).toFixed(2)),
        text
      });
    }
  } else if (result?.text && result.text.trim()) {
    const words = result.text.trim().split(/\s+/);
    const step = clipDuration / Math.max(1, Math.ceil(words.length / 4));
    for (let i = 0; i < words.length; i += 4) {
      const s = (i / 4) * step;
      cues.push({
        start: Number(s.toFixed(2)),
        end: Number(Math.min(clipDuration, s + step).toFixed(2)),
        text: words.slice(i, i + 4).join(' ')
      });
    }
  }

  onProgress?.('Captions ready', 1);
  return {
    text: String(result?.text || '').trim(),
    cues
  };
}
