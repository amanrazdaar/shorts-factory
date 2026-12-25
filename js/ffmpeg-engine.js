// FFmpeg.wasm v0.12.15 rendering engine tailored for Android Chrome.
// Upgraded pipeline supports:
// - WORKERFS zero-copy input streaming
// - Exact-duration single OR multi-segment chronological smart cuts (trim + concat, click-free audio)
// - Optional explicit slow-motion extension when source < target duration
// - Subject-aware 9:16 horizontal crop (cropXNorm) + Center Crop + Blur Fill
// - Animated Canvas 2D Opening Hook PNG overlay (full-color emojis, glow, pop-in, zoom, impact shake, exit)
// - Word-highlighted libass burned captions with safe vertical positioning
// - 3-bus audio mix (Original + Music with optional ducking + SFX track) using normalize=0 so original audio stays clear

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
 * Builds the final vertical MP4 Short with exact duration, smart cuts, subject-aware crop,
 * animated Canvas 2D hook banner, word-highlighted captions, and 3-bus audio mixing.
 */
export async function renderShortWithFFmpeg({
  file,
  segments = [{ start: 0, end: 28 }],
  targetDuration = 28,
  allowSlowExtend = false,
  styleId = 'viral',
  framing = 'smart', // 'smart' | 'crop' | 'blur'
  cropXNorm = 0.5,
  resolution = '1080', // '1080' | '720'
  cues = [],
  showCaptions = true,
  captionPosition = 'safe-low',
  wordHighlight = true,
  showHook = true,
  hookPngBytes = null,
  hookPosition = 'top', // 'top' | 'center'
  hookDuration = 2.6,
  hasSourceAudio = true,
  originalVolume = 1.0,
  musicBlob = null,
  musicVolume = 0.20,
  duckMusic = true,
  sfxBlob = null,
  sfxVolume = 0.45,
  useMultiThread = false,
  onStatus,
  onLog,
  onProgress
}) {
  const width = resolution === '720' ? 720 : 1080;
  const height = resolution === '720' ? 1280 : 1920;
  const style = getStyle(styleId);

  const cleanSegs = (Array.isArray(segments) && segments.length > 0 ? segments : [{ start: 0, end: targetDuration }])
    .map((s) => ({ start: Math.max(0, Number(s.start) || 0), end: Math.max(0.5, Number(s.end) || targetDuration) }))
    .filter((s) => s.end > s.start + 0.1);

  const segSum = cleanSegs.reduce((sum, s) => sum + (s.end - s.start), 0);
  const desiredDur = Math.max(1, Number(targetDuration) || segSum);

  // Explicit slow-mo extension only if user opted in AND source is slightly shorter (max 1.5x slowdown)
  let slowFactor = 1.0;
  if (allowSlowExtend && segSum < desiredDur - 0.15) {
    slowFactor = Math.min(1.5, desiredDur / Math.max(0.5, segSum));
  }
  const finalClipDur = Number((slowFactor > 1.005 ? Math.min(desiredDur, segSum * slowFactor) : Math.min(segSum, desiredDur)).toFixed(2));
  const useMultiSeg = cleanSegs.length > 1;

  const ff = await ensureFFmpegLoaded({
    useMultiThread,
    onStatus,
    onLog,
    onProgress: (p) => onProgress?.(0.12 + p * 0.84)
  });

  const input = await mountInputFile(ff, file, 'source.mp4');
  const assPath = '/work/captions.ass';
  const hookPath = '/work/hook.png';
  const musicPath = '/work/music.audio';
  const sfxPath = '/work/sfx.wav';
  const outPath = '/work/short_export.mp4';

  const burnSubs = showCaptions && cues.length > 0;
  const burnHook = showHook && hookPngBytes && hookPngBytes.byteLength > 0;

  try {
    const args = [];
    // Single-segment fast seek; multi-segment reads full source once and slices inside filter_complex
    if (!useMultiSeg) {
      args.push('-ss', cleanSegs[0].start.toFixed(2));
    }
    args.push('-i', input.path);

    let nextInputIdx = 1;
    let hookInputIdx = -1;
    let musicInputIdx = -1;
    let sfxInputIdx = -1;

    if (burnHook) {
      onStatus?.('Preparing animated hook overlay...', 0.10);
      await ff.writeFile(hookPath, hookPngBytes);
      const hDur = Math.min(finalClipDur, Math.max(1.2, Number(hookDuration) || 2.6)).toFixed(2);
      args.push('-loop', '1', '-t', hDur, '-i', hookPath);
      hookInputIdx = nextInputIdx++;
    }

    if (musicBlob) {
      onStatus?.('Preparing background music...', 0.11);
      await ff.writeFile(musicPath, new Uint8Array(await musicBlob.arrayBuffer()));
      args.push('-stream_loop', '-1', '-i', musicPath);
      musicInputIdx = nextInputIdx++;
    }

    if (sfxBlob) {
      onStatus?.('Preparing hook & highlight SFX...', 0.12);
      await ff.writeFile(sfxPath, new Uint8Array(await sfxBlob.arrayBuffer()));
      args.push('-i', sfxPath);
      sfxInputIdx = nextInputIdx++;
    }

    if (burnSubs) {
      onStatus?.('Generating word-highlighted captions...', 0.12);
      const assText = buildAssSubtitles({
        cues,
        styleId,
        clipDuration: finalClipDur,
        width,
        height,
        showCaptions: true,
        captionPosition,
        wordHighlight
      });
      await ff.writeFile(assPath, new TextEncoder().encode(assText));
    }

    const filterParts = [];

    // 1) Segment trimming & concatenation (preserves A/V sync + tiny click-free audio fades)
    let rawV = '[0:v]';
    let rawA = '[0:a]';

    if (useMultiSeg) {
      const concatInputs = [];
      cleanSegs.forEach((seg, idx) => {
        const segLen = Math.max(0.2, seg.end - seg.start);
        filterParts.push(
          `[0:v]trim=start=${seg.start.toFixed(2)}:end=${seg.end.toFixed(2)},setpts=PTS-STARTPTS[sv${idx}]`
        );
        if (hasSourceAudio) {
          const fadeOutSt = Math.max(0.05, segLen - 0.04).toFixed(2);
          filterParts.push(
            `[0:a]atrim=start=${seg.start.toFixed(2)}:end=${seg.end.toFixed(2)},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,afade=t=in:st=0:d=0.04,afade=t=out:st=${fadeOutSt}:d=0.04[sa${idx}]`
          );
          concatInputs.push(`[sv${idx}][sa${idx}]`);
        } else {
          concatInputs.push(`[sv${idx}]`);
        }
      });
      if (hasSourceAudio) {
        filterParts.push(`${concatInputs.join('')}concat=n=${cleanSegs.length}:v=1:a=1[cv][ca]`);
        rawV = '[cv]';
        rawA = '[ca]';
      } else {
        filterParts.push(`${concatInputs.join('')}concat=n=${cleanSegs.length}:v=1:a=0[cv]`);
        rawV = '[cv]';
      }
    }

    // Optional explicit slow-mo extension
    if (slowFactor > 1.005) {
      filterParts.push(`${rawV}setpts=${slowFactor.toFixed(4)}*PTS[slv]`);
      rawV = '[slv]';
      if (hasSourceAudio) {
        const tempo = (1 / slowFactor).toFixed(4);
        filterParts.push(`${rawA}atempo=${tempo}[sla]`);
        rawA = '[sla]';
      }
    }

    // 2) Vertical 9:16 framing + style color grading
    const gradeParts = [style.ffmpegColorFilter];
    if (style.ffmpegVignette) gradeParts.push('vignette=PI/4.8');
    gradeParts.push('setsar=1', 'format=yuv420p');

    const safeX = framing === 'crop' ? 0.5 : Math.max(0, Math.min(1, Number(cropXNorm) || 0.5));
    if (framing === 'blur') {
      filterParts.push(
        `${rawV}split=2[bg][fg]`,
        `[bg]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=20:5,eq=brightness=-0.16:saturation=1.15[bg2]`,
        `[fg]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg2]`,
        `[bg2][fg2]overlay=(W-w)/2:(H-h)/2,${gradeParts.join(',')}[vgraded]`
      );
    } else {
      filterParts.push(
        `${rawV}scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}:trunc((iw-${width})*${safeX.toFixed(3)}):0,${gradeParts.join(',')}[vgraded]`
      );
    }

    let currentV = '[vgraded]';

    // 3) Burned English captions (libass) BEFORE hook so hook sits cleanly above if both visible
    if (burnSubs) {
      filterParts.push(`${currentV}subtitles=${assPath}:fontsdir=/fonts[vsub]`);
      currentV = '[vsub]';
    }

    // 4) Animated Opening Hook PNG overlay (pop-in + zoom + damped impact shake + smooth fade/exit)
    if (burnHook && hookInputIdx >= 0) {
      const hDur = Math.min(finalClipDur, Math.max(1.2, Number(hookDuration) || 2.6));
      const exitStart = Math.max(0.6, hDur - 0.34).toFixed(2);
      const baseYRatio = hookPosition === 'center' ? 0.41 : 0.085;
      const dropPx = Math.round(56 * (height / 1920));
      const exitPx = Math.round(42 * (height / 1920));
      const shakeX = Math.round(14 * (height / 1920));
      const shakeY = Math.round(6 * (height / 1920));

      // Per-frame pop-in overshoot -> breathing zoom -> smooth exit scale
      const scaleExpr = `if(lt(t\\,0.18)\\,0.72+0.35*(t/0.18)\\,if(lt(t\\,0.32)\\,1.07-0.07*((t-0.18)/0.14)\\,if(gt(t\\,${exitStart})\\,1.02-0.10*((t-${exitStart})/0.34)\\,1.0+0.024*sin((t-0.32)*1.8))))`;

      filterParts.push(
        `[${hookInputIdx}:v]format=rgba,fade=t=in:st=0:d=0.12:alpha=1,fade=t=out:st=${exitStart}:d=0.34:alpha=1,scale=w='max(16\\,trunc(iw*(${scaleExpr})/2)*2)':h='max(16\\,trunc(ih*(${scaleExpr})/2)*2)':eval=frame[hookfx]`
      );
      filterParts.push(
        `${currentV}[hookfx]overlay=x='(W-w)/2+if(between(t\\,0.17\\,0.44)\\,${shakeX}*sin((t-0.17)*72)*exp(-(t-0.17)*11)\\,0)':y='trunc(H*${baseYRatio.toFixed(3)})+if(lt(t\\,0.20)\\,-${dropPx}*pow(1-t/0.20\\,2)\\,0)+if(gt(t\\,${exitStart})\\,-${exitPx}*pow((t-${exitStart})/0.34\\,2)\\,0)+if(between(t\\,0.17\\,0.44)\\,${shakeY}*cos((t-0.17)*64)*exp(-(t-0.17)*11)\\,0)':eof_action=pass:shortest=0[vhook]`
      );
      currentV = '[vhook]';
    }

    filterParts.push(`${currentV}format=yuv420p[vout]`);

    // 5) Independent 3-bus audio mix (normalize=0 preserves full original audio loudness!)
    const fadeOutStart = Math.max(0.4, finalClipDur - 1.1).toFixed(2);
    const origVol = Math.max(0, Math.min(1.5, Number(originalVolume) ?? 1.0)).toFixed(2);
    const musVol = Math.max(0, Math.min(1.0, Number(musicVolume) ?? 0.20)).toFixed(2);
    const fxVol = Math.max(0, Math.min(1.2, Number(sfxVolume) ?? 0.45)).toFixed(2);

    const mixInputs = [];
    if (hasSourceAudio && Number(origVol) > 0.005) {
      if (musicInputIdx >= 0 && duckMusic && Number(musVol) > 0.005) {
        filterParts.push(
          `${rawA}aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=${origVol},asplit=2[orig][sc]`
        );
      } else {
        filterParts.push(
          `${rawA}aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=${origVol}[orig]`
        );
      }
      mixInputs.push('[orig]');
    }

    if (musicInputIdx >= 0 && Number(musVol) > 0.005) {
      filterParts.push(
        `[${musicInputIdx}:a]atrim=0:${finalClipDur.toFixed(2)},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=${musVol},afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeOutStart}:d=1.1[musraw]`
      );
      if (hasSourceAudio && Number(origVol) > 0.005 && duckMusic) {
        filterParts.push(
          `[musraw][sc]sidechaincompress=threshold=0.04:ratio=4.5:attack=40:release=320[mus]`
        );
      } else {
        filterParts.push(`[musraw]anull[mus]`);
      }
      mixInputs.push('[mus]');
    }

    if (sfxInputIdx >= 0 && Number(fxVol) > 0.005) {
      filterParts.push(
        `[${sfxInputIdx}:a]atrim=0:${finalClipDur.toFixed(2)},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=${fxVol}[sfx]`
      );
      mixInputs.push('[sfx]');
    }

    let audioMap = null;
    if (mixInputs.length === 1) {
      filterParts.push(`${mixInputs[0]}atrim=0:${finalClipDur.toFixed(2)},alimiter=limit=0.95[aout]`);
      audioMap = '[aout]';
    } else if (mixInputs.length > 1) {
      filterParts.push(
        `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=2:normalize=0,atrim=0:${finalClipDur.toFixed(2)},alimiter=limit=0.95[aout]`
      );
      audioMap = '[aout]';
    }

    args.push(
      '-filter_complex', filterParts.join(';'),
      '-map', '[vout]'
    );

    if (audioMap) {
      args.push('-map', audioMap, '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '44100');
    } else {
      args.push('-an');
    }

    args.push(
      '-t', finalClipDur.toFixed(2),
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', resolution === '720' ? '24' : '23',
      '-profile:v', 'high',
      '-level', '4.1',
      '-vsync', 'cfr',
      '-r', '30',
      '-avoid_negative_ts', 'make_zero',
      '-movflags', '+faststart',
      '-y',
      outPath
    );

    onLog?.(`$ ffmpeg ${args.join(' ')}`);
    onStatus?.(`Rendering ${width}×${height} (${finalClipDur.toFixed(1)}s) MP4...`, 0.14);

    const exitCode = await ff.exec(args);
    if (exitCode !== 0) {
      throw new Error(`FFmpeg failed (code ${exitCode}). Try 720p Safe Mode or disable animated hook/ducking.`);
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
      durationSec: finalClipDur,
      sizeBytes: mp4Blob.size,
      mode: loadedMode,
      command: `ffmpeg ${args.join(' ')}`
    };
  } finally {
    await input.cleanup();
    for (const p of [assPath, hookPath, musicPath, sfxPath, outPath]) {
      try { await ff.deleteFile(p); } catch {}
    }
  }
}

/**
 * Generates a real 30.0-second animated sports/action test MP4 directly in FFmpeg.wasm.
 * Features a moving subject across the frame, varied audio bursts, and a quiet pause
 * around 14-16s so smart dead-time trimming (30s -> 28s) can be verified cleanly!
 */
export async function generateDemoMp4({ onStatus, onProgress, onLog } = {}) {
  const ff = await ensureFFmpegLoaded({
    useMultiThread: false,
    onStatus,
    onLog,
    onProgress: (p) => onProgress?.(0.15 + p * 0.8)
  });

  const outPath = '/work/demo_30s_source.mp4';
  try {
    onStatus?.('Generating 30s action test clip...', 0.2);
    const args = [
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=30',
      '-vf',
      "drawbox=x='180+760*(0.5+0.5*sin(t*0.9))':y=280:w=160:h=200:color=#FF5A26@0.95:t=fill," +
      "drawtext=fontfile=/fonts/DejaVuSans-Bold.ttf:text='%{pts\\:hms}':fontsize=36:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=10:x=(w-text_w)/2:y=h-76," +
      "drawtext=fontfile=/fonts/DejaVuSans-Bold.ttf:text='30S ACTION DEMO':fontsize=34:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=10:x=(w-text_w)/2:y=h*0.44",
      '-af',
      "volume='if(between(t,14,16),0.02,0.22+0.25*between(t,2,7)+0.35*between(t,20,26))':eval=frame",
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '27', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-t', '30', '-shortest', '-movflags', '+faststart',
      '-y', outPath
    ];
    const code = await ff.exec(args);
    if (code !== 0) throw new Error(`Demo clip generation failed (${code})`);
    const data = await ff.readFile(outPath);
    const blob = new Blob([data.buffer], { type: 'video/mp4' });
    onProgress?.(1);
    onStatus?.('30s test clip ready', 1);
    return new File([blob], 'human-vs-robot-demo-30s.mp4', { type: 'video/mp4' });
  } finally {
    try { await ff.deleteFile(outPath); } catch {}
  }
}
