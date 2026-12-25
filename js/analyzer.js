// Local highlight analyzer: combines Web Audio RMS energy + onset peaks + visual motion deltas.
// Designed for Android Chrome memory limits: downsamples aggressively and never buffers raw video frames.

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function normalizeArray(arr) {
  let max = 0;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] > max) max = arr[i];
  }
  if (max <= 1e-6) return arr.map(() => 0);
  return arr.map((v) => v / max);
}

/**
 * Decodes audio via Web Audio API and computes 1-second RMS energy and onset delta bins.
 * Skips audio decode gracefully if file is very large (> 90 MB) or has no audio track.
 */
async function analyzeAudioEnergy(file, duration, onProgress) {
  const bins = Math.max(1, Math.ceil(duration));
  const empty = {
    rms: new Array(bins).fill(0),
    onset: new Array(bins).fill(0),
    hasAudio: false,
    skippedReason: null
  };

  if (file.size > 90 * 1024 * 1024) {
    empty.skippedReason = 'File > 90 MB; used visual motion scoring to protect mobile RAM';
    return empty;
  }

  let audioCtx;
  try {
    onProgress?.('Scanning audio peaks...', 0.2);
    const arrayBuffer = await file.arrayBuffer();
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return empty;
    audioCtx = new Ctx();
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);

    const sampleRate = audioBuffer.sampleRate;
    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
    const samplesPerBin = Math.max(1, Math.floor(sampleRate));

    const rms = new Array(bins).fill(0);
    const onset = new Array(bins).fill(0);

    for (let b = 0; b < bins; b++) {
      const start = b * samplesPerBin;
      const end = Math.min(ch0.length, start + samplesPerBin);
      if (end <= start) break;
      // Step by 4 to keep analysis instant on budget Android CPUs
      let sumSq = 0;
      let count = 0;
      let peak = 0;
      for (let i = start; i < end; i += 4) {
        const s = ch1 ? 0.5 * (ch0[i] + ch1[i]) : ch0[i];
        const abs = Math.abs(s);
        sumSq += s * s;
        if (abs > peak) peak = abs;
        count++;
      }
      const val = count > 0 ? Math.sqrt(sumSq / count) : 0;
      rms[b] = val;
      onset[b] = Math.max(0, peak - val); // transient punch proxy
    }

    const hasSignal = rms.some((v) => v > 0.002);
    return {
      rms: normalizeArray(rms),
      onset: normalizeArray(onset),
      hasAudio: hasSignal,
      skippedReason: hasSignal ? null : 'Source video appears silent; scored by visual motion'
    };
  } catch (err) {
    return {
      ...empty,
      skippedReason: 'Could not decode audio in Web Audio API; scored by visual motion'
    };
  } finally {
    if (audioCtx && audioCtx.state !== 'closed') {
      await audioCtx.close().catch(() => {});
    }
  }
}

/**
 * Samples low-resolution video frames (64x36) across the clip to estimate motion / cut energy.
 */
async function analyzeVisualMotion(objectUrl, duration, onProgress) {
  const bins = Math.max(1, Math.ceil(duration));
  const motion = new Array(bins).fill(0);
  const sampleCount = Math.min(28, Math.max(6, Math.round(duration / 2)));

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = objectUrl;

  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 36;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  await new Promise((resolve) => {
    const done = () => resolve();
    video.addEventListener('loadedmetadata', done, { once: true });
    video.addEventListener('error', done, { once: true });
    setTimeout(done, 4000);
  });

  if (!video.videoWidth) return normalizeArray(motion);

  let prev = null;
  for (let i = 0; i < sampleCount; i++) {
    const t = Math.min(Math.max(0, duration - 0.1), (i / sampleCount) * duration);
    onProgress?.('Scanning scene motion...', 0.45 + (i / sampleCount) * 0.45);
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      video.addEventListener('seeked', finish, { once: true });
      setTimeout(finish, 900);
      video.currentTime = t;
    });

    try {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      if (prev) {
        let diff = 0;
        for (let p = 0; p < img.length; p += 16) {
          diff += Math.abs(img[p] - prev[p]) + Math.abs(img[p + 1] - prev[p + 1]) + Math.abs(img[p + 2] - prev[p + 2]);
        }
        const binIdx = Math.min(bins - 1, Math.floor(t));
        motion[binIdx] = Math.max(motion[binIdx], diff);
      }
      prev = new Uint8ClampedArray(img);
    } catch {
      // Ignore single frame errors on quirky codecs
    }
  }

  video.removeAttribute('src');
  video.load();

  // Fill sparse bins via gentle linear interpolation
  const norm = normalizeArray(motion);
  let lastVal = norm.find((v) => v > 0) || 0.2;
  for (let i = 0; i < norm.length; i++) {
    if (norm[i] > 0) {
      lastVal = norm[i];
    } else {
      norm[i] = lastVal * 0.7;
    }
  }
  return norm;
}

/**
 * Computes combined excitement curve and picks top non-overlapping 25–30s highlight windows.
 */
export async function analyzeVideoHighlights({
  file,
  objectUrl,
  duration,
  targetDuration = 28,
  onProgress
}) {
  const safeDuration = Math.max(1, Number(duration) || 1);
  const clipLen = Math.min(safeDuration, clamp(targetDuration, 10, 30));

  const audio = await analyzeAudioEnergy(file, safeDuration, onProgress);
  const motion = await analyzeVisualMotion(objectUrl, safeDuration, onProgress);

  const bins = Math.max(1, Math.ceil(safeDuration));
  const curve = new Array(bins).fill(0);
  for (let i = 0; i < bins; i++) {
    if (audio.hasAudio) {
      curve[i] = clamp(audio.rms[i] * 0.5 + audio.onset[i] * 0.28 + motion[i] * 0.22, 0, 1);
    } else {
      curve[i] = clamp(motion[i], 0, 1);
    }
  }

  const moments = [];
  if (safeDuration <= clipLen + 2) {
    const avg = curve.reduce((a, b) => a + b, 0) / curve.length;
    moments.push({
      id: 'm0',
      label: 'Full Highlight Clip',
      start: 0,
      end: safeDuration,
      peakTime: curve.indexOf(Math.max(...curve)),
      score: Math.round(clamp(avg * 100 + 25, 45, 99)),
      reason: audio.hasAudio ? 'Balanced audio & visual energy' : 'Visual motion peak'
    });
  } else {
    const winBins = Math.max(1, Math.round(clipLen));
    const candidates = [];
    for (let s = 0; s <= bins - winBins; s++) {
      let sum = 0;
      let peak = 0;
      let peakIdx = s;
      // Weight first 4 seconds higher so opening hook grabs attention immediately
      let hookSum = 0;
      const hookEnd = Math.min(bins, s + 4);
      for (let i = s; i < s + winBins && i < bins; i++) {
        sum += curve[i];
        if (curve[i] > peak) {
          peak = curve[i];
          peakIdx = i;
        }
        if (i < hookEnd) hookSum += curve[i];
      }
      const avg = sum / winBins;
      const hookAvg = hookSum / Math.max(1, hookEnd - s);
      const rawScore = avg * 0.52 + peak * 0.28 + hookAvg * 0.20;
      candidates.push({
        start: s,
        end: Math.min(safeDuration, s + clipLen),
        peakTime: peakIdx,
        rawScore,
        avg,
        peak,
        hookAvg
      });
    }

    candidates.sort((a, b) => b.rawScore - a.rawScore);

    // Pick up to 3 well-separated windows
    const minGap = Math.max(8, clipLen * 0.45);
    for (const cand of candidates) {
      if (moments.length >= 3) break;
      const overlaps = moments.some((m) => Math.abs(m.start - cand.start) < minGap);
      if (overlaps) continue;
      const idx = moments.length;
      const reason = cand.hookAvg > 0.55
        ? 'Strong opening hook & energy'
        : cand.peak > 0.72
          ? 'Sharp peak action spike'
          : 'High sustained engagement';
      moments.push({
        id: `m${idx}`,
        label: idx === 0 ? 'Best Hook Moment' : idx === 1 ? 'Peak Action Cut' : 'Strong Alternative',
        start: cand.start,
        end: cand.end,
        peakTime: cand.peakTime,
        score: Math.round(clamp(cand.rawScore * 100 + 22, 48, 99)),
        reason
      });
    }
  }

  onProgress?.('Analysis complete', 1);
  return {
    curve,
    audioRms: audio.rms,
    motion,
    hasAudio: audio.hasAudio,
    skippedReason: audio.skippedReason,
    moments
  };
}

/**
 * Draws a crisp energy curve + selected clip window onto the timeline canvas.
 */
export function drawEnergyCurve(canvas, curve, duration, clipStart, clipEnd, playheadTime = 0) {
  if (!canvas || !curve || !curve.length) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth || 320;
  const h = canvas.clientHeight || 82;
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // Subtle baseline
  ctx.fillStyle = '#121417';
  ctx.fillRect(0, 0, w, h);

  const safeDur = Math.max(1, duration || 1);
  const selX = (clipStart / safeDur) * w;
  const selW = Math.max(4, ((clipEnd - clipStart) / safeDur) * w);

  // Selected highlight window tint
  ctx.fillStyle = 'rgba(255, 90, 38, 0.16)';
  ctx.fillRect(selX, 0, selW, h);

  // Draw bars
  const barCount = Math.min(84, Math.max(24, curve.length));
  const gap = 1.5;
  const barW = Math.max(1.5, (w - gap * (barCount - 1)) / barCount);

  for (let i = 0; i < barCount; i++) {
    const startIdx = Math.floor((i / barCount) * curve.length);
    const endIdx = Math.max(startIdx + 1, Math.floor(((i + 1) / barCount) * curve.length));
    let sum = 0;
    for (let j = startIdx; j < endIdx && j < curve.length; j++) sum += curve[j];
    const val = sum / (endIdx - startIdx);
    const bh = Math.max(4, val * (h - 20));
    const x = i * (barW + gap);
    const t = (i / barCount) * safeDur;
    const inside = t >= clipStart && t <= clipEnd;
    ctx.fillStyle = inside ? '#ff5a26' : 'rgba(177, 182, 194, 0.32)';
    const y = h - 8 - bh;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(x, y, barW, bh, 2) : ctx.rect(x, y, barW, bh);
    ctx.fill();
  }

  // Selection edges
  ctx.fillStyle = '#ffb020';
  ctx.fillRect(selX, 0, 2, h);
  ctx.fillRect(Math.min(w - 2, selX + selW - 2), 0, 2, h);

  // Playhead
  const px = clamp((playheadTime / safeDur) * w, 0, w - 1.5);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(px, 0, 1.5, h);
}
