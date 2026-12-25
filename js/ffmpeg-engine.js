// FFmpeg.wasm v0.12.15 rendering engine tailored for Android Chrome.
// Key mobile optimizations:
// - Local same-origin worker wrapper (./vendor/ffmpeg/) avoids Worker CORS errors.
// - Checks for local ffmpeg-core.wasm first, otherwise loads @ffmpeg/core@0.12.10 from jsDelivr (keeps deploy < 25 MiB).
// - Uses WORKERFS zero-copy file mount so large MP4 inputs never duplicate into WASM linear memory.
// - Supports single-threaded ST (lowest RAM, works everywhere) and optional MT (when crossOriginIsolated).

import { FFmpeg } from '../vendor/ffmpeg/index.js';
import { toBlobURL, fetchFile } from '../vendor/util/index.js';
import { getStyle } from './styles.js';
import { buildAssSubtitles } from './ass.js';

const CORE_ST_CDN = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm';
const CORE_MT_CDN = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.10/dist/esm';
const LOCAL_CORE_DIR = './vendor/ffmpeg/core';

let ffmpeg = null;
let loadedMode = null; // 'st' | 'mt'
let mountCounter = 0;
let activeLogCb = null;
let activeProgressCb = null;

async function localCoreExists() {
  if (!new URLSearchParams(window.location.search).has('localCore')) return false;
  try {
    const res = await fetch(`${LOCAL_CORE_DIR}/ffmpeg-core.wasm`, { method: 'HEAD' });
    return res.ok;
  } catch {
    return false;
  }
}

export function isMultiThreadSupported() {
  return Boolean(window.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined');
}

export async function ensureFFmpegLoaded({
  useMultiThread = false,
  onStatus,
  onLog,
  onProgress
} = {}) {
  activeLogCb = onLog || null;
  activeProgressCb = onProgress || null;

  const targetMode = useMultiThread && isMultiThreadSupported() ? 'mt' : 'st';
  if (ffmpeg && ffmpeg.loaded && loadedMode === targetMode) {
    return ffmpeg;
  }

  if (ffmpeg) {
    try { ffmpeg.terminate(); } catch {}
    ffmpeg = null;
  }

  ffmpeg = new FFmpeg();
  ffmpeg.on('log', ({ message }) => {
    activeLogCb?.(message);
  });
  ffmpeg.on('progress', ({ progress }) => {
    const p = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
    activeProgressCb?.(p);
  });

  onStatus?.(`Loading FFmpeg (${targetMode === 'mt' ? 'multi-thread' : 'single-thread'})...`, 0.04);

  const hasLocal = targetMode === 'st' && (await localCoreExists());
  const baseURL = hasLocal ? LOCAL_CORE_DIR : (targetMode === 'mt' ? CORE_MT_CDN : CORE_ST_CDN);

  const loadConfig = {
    coreURL: await toBlobURL(`${baseURL}/ffmpeg-core.js`, 'text/javascript'),
    wasmURL: await toBlobURL(`${baseURL}/ffmpeg-core.wasm`, 'application/wasm')
  };

  if (targetMode === 'mt') {
    loadConfig.workerURL = await toBlobURL(`${baseURL}/ffmpeg-core.worker.js`, 'text/javascript');
  }

  await ffmpeg.load(loadConfig);
  loadedMode = targetMode;

  // Ensure working folders exist & cache bundled font once for libass caption burning
  try { await ffmpeg.createDir('/fonts'); } catch {}
  try { await ffmpeg.createDir('/work'); } catch {}
  try {
    const fontResp = await fetch('./vendor/fonts/DejaVuSans-Bold.ttf');
    if (fontResp.ok) {
      const fontBytes = new Uint8Array(await fontResp.arrayBuffer());
      await ffmpeg.writeFile('/fonts/DejaVuSans-Bold.ttf', fontBytes);
    }
  } catch (err) {
    activeLogCb?.(`[warn] Font load skipped: ${err?.message || err}`);
  }

  onStatus?.('FFmpeg engine ready', 0.1);
  return ffmpeg;
}

export function cancelFFmpeg() {
  if (ffmpeg) {
    try { ffmpeg.terminate(); } catch {}
    ffmpeg = null;
    loadedMode = null;
  }
}

/**
 * Safely mounts a File via WORKERFS (zero-copy read-only streaming) with MEMFS fallback.
 */
async function mountInputFile(ff, file, safeName) {
  mountCounter++;
  const mountDir = `/in_${mountCounter}`;
  try {
    await ff.createDir(mountDir);
    const renamed = new File([file], safeName, { type: file.type || 'video/mp4' });
    await ff.mount('WORKERFS', { files: [renamed] }, mountDir);
    return {
      path: `${mountDir}/${safeName}`,
      cleanup: async () => {
        try { await ff.unmount(mountDir); } catch {}
        try { await ff.deleteDir(mountDir); } catch {}
      }
    };
  } catch (err) {
    activeLogCb?.(`[info] WORKERFS unavailable, using MEMFS copy (${err?.message || err})`);
    const memPath = `/work/${safeName}`;
    await ff.writeFile(memPath, await fetchFile(file));
    return {
      path: memPath,
      cleanup: async () => {
        try { await ff.deleteFile(memPath); } catch {}
      }
    };
  }
}

/**
 * Extracts a 16 kHz mono WAV slice using FFmpeg (fallback for codecs Web Audio can't decode).
 */
export async function extractWavSliceWithFFmpeg(file, startSec, durationSec, options = {}) {
  const ff = await ensureFFmpegLoaded(options);
  const input = await mountInputFile(ff, file, 'audio_src.mp4');
  const outPath = '/work/whisper_in.wav';
  try {
    const code = await ff.exec([
      '-ss', String(Math.max(0, startSec).toFixed(2)),
      '-i', input.path,
      '-t', String(Math.max(1, durationSec).toFixed(2)),
      '-vn',
      '-ac', '1',
      '-ar', '16000',
      '-c:a', 'pcm_s16le',
      '-y',
      outPath
    ]);
    if (code !== 0) throw new Error(`FFmpeg audio extract exited with code ${code}`);
    const data = await ff.readFile(outPath);
    return new Blob([data.buffer], { type: 'audio/wav' });
  } finally {
    await input.cleanup();
    try { await ff.deleteFile(outPath); } catch {}
  }
}

/**
 * Renders the final vertical MP4 Short (1080x1920 or 720x1280 Safe Mode) with FFmpeg.wasm.
 */
export async function renderShortWithFFmpeg({
  file,
  startSec = 0,
  durationSec = 28,
  styleId = 'viral',
  framing = 'crop', // 'crop' | 'blur'
  resolution = '1080', // '1080' | '720'
  cues = [],
  hookText = '',
  showCaptions = true,
  showHook = true,
  hasSourceAudio = true,
  musicBlob = null,
  musicVolume = 0.22,
  duckMusic = true,
  useMultiThread = false,
  onStatus,
  onLog,
  onProgress
}) {
  const width = resolution === '720' ? 720 : 1080;
  const height = resolution === '720' ? 1280 : 1920;
  const style = getStyle(styleId);
  const clipDur = Math.max(1, Math.min(35, Number(durationSec) || 28));

  const ff = await ensureFFmpegLoaded({
    useMultiThread,
    onStatus,
    onLog,
    onProgress: (p) => onProgress?.(0.12 + p * 0.84)
  });

  const input = await mountInputFile(ff, file, 'source.mp4');
  const assPath = '/work/captions.ass';
  const musicPath = '/work/music.audio';
  const outPath = '/work/short_export.mp4';

  const burnSubs = (showCaptions && cues.length > 0) || (showHook && hookText.trim().length > 0);

  try {
    if (burnSubs) {
      onStatus?.('Generating styled captions & hook overlay...', 0.11);
      const assText = buildAssSubtitles({
        cues,
        styleId,
        hookText,
        hookDuration: 3.2,
        clipDuration: clipDur,
        width,
        height,
        showCaptions,
        showHook
      });
      await ff.writeFile(assPath, new TextEncoder().encode(assText));
    }

    let hasMusic = false;
    if (musicBlob) {
      onStatus?.('Preparing background music track...', 0.12);
      const musicBytes = new Uint8Array(await musicBlob.arrayBuffer());
      await ff.writeFile(musicPath, musicBytes);
      hasMusic = true;
    }

    // Build FFmpeg video filter chain
    const postFilters = [style.ffmpegColorFilter];
    if (style.ffmpegVignette) postFilters.push('vignette=PI/4.8');
    if (burnSubs) postFilters.push(`subtitles=${assPath}:fontsdir=/fonts`);
    postFilters.push('setsar=1', 'format=yuv420p');

    const filterParts = [];
    if (framing === 'blur') {
      // Split into blurred 9:16 fill background + sharp fit foreground
      filterParts.push(
        `[0:v]split=2[bg][fg]`,
        `[bg]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=20:5,eq=brightness=-0.16:saturation=1.15[bg2]`,
        `[fg]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg2]`,
        `[bg2][fg2]overlay=(W-w)/2:(H-h)/2,${postFilters.join(',')}[vout]`
      );
    } else {
      filterParts.push(
        `[0:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},${postFilters.join(',')}[vout]`
      );
    }

    const args = [
      '-ss', String(Math.max(0, startSec).toFixed(2)),
      '-i', input.path
    ];

    if (hasMusic) {
      args.push('-stream_loop', '-1', '-i', musicPath);
    }

    const fadeOutStart = Math.max(0.5, clipDur - 1.2).toFixed(2);
    let audioMap = null;

    if (hasSourceAudio && hasMusic) {
      const vol = Math.max(0, Math.min(1, Number(musicVolume) || 0.22)).toFixed(2);
      if (duckMusic) {
        filterParts.push(
          `[0:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=1.0,asplit=2[orig][sc]`,
          `[1:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=${vol},afade=t=in:st=0:d=0.5,afade=t=out:st=${fadeOutStart}:d=1.2[mus]`,
          `[mus][sc]sidechaincompress=threshold=0.04:ratio=5:attack=40:release=320[musd]`,
          `[orig][musd]amix=inputs=2:duration=first:dropout_transition=2,alimiter=limit=0.95[aout]`
        );
      } else {
        filterParts.push(
          `[0:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=1.0[orig]`,
          `[1:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=${vol},afade=t=in:st=0:d=0.5,afade=t=out:st=${fadeOutStart}:d=1.2[mus]`,
          `[orig][mus]amix=inputs=2:duration=first:dropout_transition=2,alimiter=limit=0.95[aout]`
        );
      }
      audioMap = '[aout]';
    } else if (hasSourceAudio) {
      filterParts.push(`[0:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=1.0,alimiter=limit=0.95[aout]`);
      audioMap = '[aout]';
    } else if (hasMusic) {
      const vol = Math.max(0.1, Math.min(1, Number(musicVolume) || 0.35)).toFixed(2);
      filterParts.push(
        `[1:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=${vol},afade=t=in:st=0:d=0.5,afade=t=out:st=${fadeOutStart}:d=1.2,alimiter=limit=0.95[aout]`
      );
      audioMap = '[aout]';
    }

    args.push(
      '-t', String(clipDur.toFixed(2)),
      '-filter_complex', filterParts.join(';'),
      '-map', '[vout]'
    );

    if (audioMap) {
      args.push('-map', audioMap, '-c:a', 'aac', '-b:a', '128k', '-ac', '2');
    } else {
      args.push('-an');
    }

    args.push(
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', resolution === '720' ? '24' : '23',
      '-profile:v', 'high',
      '-level', '4.1',
      '-r', '30',
      '-movflags', '+faststart',
      '-y',
      outPath
    );

    onLog?.(`$ ffmpeg ${args.join(' ')}`);
    onStatus?.(`Rendering ${width}×${height} MP4 with FFmpeg...`, 0.14);

    const exitCode = await ff.exec(args);
    if (exitCode !== 0) {
      throw new Error(`FFmpeg failed with exit code ${exitCode}. Try 720p Safe Mode or disable music ducking.`);
    }

    onStatus?.('Packaging MP4 output...', 0.97);
    const outData = await ff.readFile(outPath);
    const mp4Blob = new Blob([outData.buffer], { type: 'video/mp4' });
    onProgress?.(1);
    onStatus?.('Export complete!', 1);

    return {
      blob: mp4Blob,
      width,
      height,
      sizeBytes: mp4Blob.size,
      mode: loadedMode,
      command: `ffmpeg ${args.join(' ')}`
    };
  } finally {
    await input.cleanup();
    for (const p of [assPath, musicPath, outPath]) {
      try { await ff.deleteFile(p); } catch {}
    }
  }
}

/**
 * Generates a real 12-second animated landscape 16:9 test MP4 with audio directly in FFmpeg.wasm.
 */
export async function generateDemoMp4({ onStatus, onProgress, onLog } = {}) {
  const ff = await ensureFFmpegLoaded({
    useMultiThread: false,
    onStatus,
    onLog,
    onProgress: (p) => onProgress?.(0.15 + p * 0.8)
  });

  const outPath = '/work/demo_source.mp4';
  try {
    onStatus?.('Generating 12s animated test clip...', 0.2);
    const args = [
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=12',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=12',
      '-vf', "drawtext=fontfile=/fonts/DejaVuSans-Bold.ttf:text='DEMO CLIP':fontsize=42:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=14:x=(w-text_w)/2:y=h*0.46,eq=saturation=1.15",
      '-af', "volume='0.18+0.25*between(t,3,6)+0.35*between(t,8,10)':eval=frame",
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-shortest', '-movflags', '+faststart',
      '-y', outPath
    ];
    const code = await ff.exec(args);
    if (code !== 0) throw new Error(`Demo clip generation failed (${code})`);
    const data = await ff.readFile(outPath);
    const blob = new Blob([data.buffer], { type: 'video/mp4' });
    onProgress?.(1);
    onStatus?.('Test clip ready', 1);
    return new File([blob], 'shorts-factory-demo.mp4', { type: 'video/mp4' });
  } finally {
    try { await ff.deleteFile(outPath); } catch {}
  }
}

