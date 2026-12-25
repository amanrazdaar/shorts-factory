// Local highlight analyzer & smart edit planner:
// - Audio RMS energy + onset peaks + visual motion deltas
// - Dead-time / pause removal for exact custom target durations (e.g., 30s -> 28s)
// - Motion & saliency-weighted horizontal centroid tracking for subject-aware 9:16 cropping
// Designed for Android Chrome memory limits: downsamples frames to 64x36 and never buffers raw video.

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
    onProgress?.('Scanning audio peaks...', 0.18);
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
      onset[b] = Math.max(0, peak - val);
    }

    const hasSignal = rms.some((v) => v > 0.002);
    return {
      rms: normalizeArray(rms),
      onset: normalizeArray(onset),
      hasAudio: hasSignal,
      skippedReason: hasSignal ? null : 'Source video appears silent; scored by visual motion'
    };
  } catch {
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
 * Samples low-resolution video frames (64x36) across the clip to estimate:
 *  1) per-second visual motion / cut energy
 *  2) horizontal subject saliency/motion centroid (cropXNorm in [0..1])
 */
async function analyzeVisualMotionAndSubject(objectUrl, duration, onProgress) {
  const bins = Math.max(1, Math.ceil(duration));
  const motion = new Array(bins).fill(0);
  const cols = 9;
  const colWeights = new Array(cols).fill(0);
  const sampleCount = Math.min(30, Math.max(8, Math.round(duration / 1.5)));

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

  if (!video.videoWidth) {
    return { motion: normalizeArray(motion), cropXNorm: 0.5 };
  }

  let prev = null;
  for (let i = 0; i < sampleCount; i++) {
    const t = Math.min(Math.max(0, duration - 0.1), (i / sampleCount) * duration);
    onProgress?.('Scanning action & subject position...', 0.42 + (i / sampleCount) * 0.48);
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
      let frameDiff = 0;

      for (let y = 2; y < 34; y += 2) {
        for (let x = 0; x < 64; x += 2) {
          const p = (y * 64 + x) * 4;
          const r = img[p];
          const g = img[p + 1];
          const b = img[p + 2];

          // Saliency: color saturation + contrast proxy helps track jerseys, robots, balls, subjects
          const maxC = Math.max(r, g, b);
          const minC = Math.min(r, g, b);
          const sat = maxC - minC;
          let mDiff = 0;
          if (prev) {
            mDiff = Math.abs(r - prev[p]) + Math.abs(g - prev[p + 1]) + Math.abs(b - prev[p + 2]);
            frameDiff += mDiff;
          }
          const col = Math.min(cols - 1, Math.floor((x / 64) * cols));
          // Weight motion strongly plus slight saliency bias toward colorful/active objects
          colWeights[col] += mDiff * 1.4 + sat * 0.12;
        }
      }

      if (prev) {
        const binIdx = Math.min(bins - 1, Math.floor(t));
        motion[binIdx] = Math.max(motion[binIdx], frameDiff);
      }
      prev = new Uint8ClampedArray(img);
    } catch {
      // Ignore single frame decode quirks
    }
  }

  video.removeAttribute('src');
  video.load();

  // Interpolate sparse motion bins
  const norm = normalizeArray(motion);
  let lastVal = norm.find((v) => v > 0) || 0.2;
  for (let i = 0; i < norm.length; i++) {
    if (norm[i] > 0) lastVal = norm[i];
    else norm[i] = lastVal * 0.72;
  }

  // Compute smoothed horizontal centroid (clamped softly so crop stays well framed)
  let wSum = 0;
  let wxSum = 0;
  for (let c = 0; c < cols; c++) {
    const center = (c + 0.5) / cols;
    const w = Math.max(0, colWeights[c]);
    wSum += w;
    wxSum += w * center;
  }
  const rawX = wSum > 1e-3 ? wxSum / wSum : 0.5;
  // Blend slightly with 0.5 to avoid jittery extreme edges when motion spans full width
  const cropXNorm = Number(clamp(rawX * 0.8 + 0.5 * 0.2, 0.12, 0.88).toFixed(2));

  return { motion: norm, cropXNorm };
}

/**
 * Computes combined excitement curve, subject horizontal centroid,
 * and top non-overlapping highlight windows.
 */
export async function analyzeVideoHighlights({
  file,
  objectUrl,
  duration,
  targetDuration = 28,
  onProgress
}) {
  const safeDuration = Math.max(1, Number(duration) || 1);
  const clipLen = Math.min(safeDuration, clamp(targetDuration, 5, 60));

  const audio = await analyzeAudioEnergy(file, safeDuration, onProgress);
  const visual = await analyzeVisualMotionAndSubject(objectUrl, safeDuration, onProgress);
  const motion = visual.motion;

  const bins = Math.max(1, Math.ceil(safeDuration));
  const curve = new Array(bins).fill(0);
  for (let i = 0; i < bins; i++) {
    if (audio.hasAudio) {
      curve[i] = clamp(audio.rms[i] * 0.48 + audio.onset[i] * 0.28 + motion[i] * 0.24, 0, 1);
    } else {
      curve[i] = clamp(motion[i], 0, 1);
    }
  }

  // Identify lowest-energy dead-time bins (for smart trimming explanation)
  const deadBins = [];
  for (let i = 0; i < bins; i++) {
    if (curve[i] < 0.28) deadBins.push(i);
  }

  const moments = [];
  if (safeDuration <= clipLen + 0.6) {
    const avg = curve.reduce((a, b) => a + b, 0) / curve.length;
    moments.push({
      id: 'm0',
      label: 'Full Action Sequence',
      start: 0,
      end: Number(safeDuration.toFixed(2)),
      peakTime: curve.indexOf(Math.max(...curve)),
      score: Math.round(clamp(avg * 100 + 25, 45, 99)),
      reason: audio.hasAudio ? 'Preserves complete sequence & audio' : 'Visual motion peak'
    });
  } else {
    const winBins = Math.max(1, Math.round(clipLen));
    const candidates = [];
    for (let s = 0; s <= Math.max(0, bins - winBins); s++) {
      let sum = 0;
      let peak = 0;
      let peakIdx = s;
      let hookSum = 0;
      const hookEnd = Math.min(bins, s + 3);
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
        end: Number(Math.min(safeDuration, s + clipLen).toFixed(2)),
        peakTime: peakIdx,
        rawScore,
        avg,
        peak,
        hookAvg
      });
    }

    candidates.sort((a, b) => b.rawScore - a.rawScore);

    const minGap = Math.max(3, Math.min(10, clipLen * 0.35));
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
    deadBins,
    cropXNorm: visual.cropXNorm,
    skippedReason: audio.skippedReason,
    moments
  };
}

/**
 * Builds an exact-duration chronological edit plan (segments summing to targetDuration).
 * - Preserves story sequence (always chronological).
 * - When shortening (e.g., 30s -> 28s), intelligently removes the lowest-energy dead time:
 *     * If removing quiet head/tail works cleanly, keeps ONE smooth contiguous segment.
 *     * If the quietest pause is inside the middle, cuts that dead pause out into 2 smooth segments.
 * - Never silently slows or loops a shorter source clip.
 */
export function buildSmartEditPlan({
  curve = [],
  sourceDuration,
  targetDuration,
  mode = 'smart', // 'smart' | 'manual'
  manualStart = 0,
  manualEnd = null
}) {
  const srcDur = Math.max(0.5, Number(sourceDuration) || 1);
  const tgtDur = Math.max(1, Number(targetDuration) || srcDur);

  if (mode === 'manual') {
    const s = clamp(Number(manualStart) || 0, 0, Math.max(0, srcDur - 0.5));
    const e = clamp(manualEnd != null ? Number(manualEnd) : srcDur, s + 0.5, srcDur);
    return {
      segments: [{ start: Number(s.toFixed(2)), end: Number(e.toFixed(2)) }],
      removedRanges: [],
      outputDuration: Number((e - s).toFixed(2)),
      strategy: 'Manual trim range',
      isShorterThanTarget: (e - s) < tgtDur - 0.15
    };
  }

  // If target >= source, keep entire original sequence (do not fabricate/slow footage)
  if (tgtDur >= srcDur - 0.05) {
    return {
      segments: [{ start: 0, end: Number(srcDur.toFixed(2)) }],
      removedRanges: [],
      outputDuration: Number(srcDur.toFixed(2)),
      strategy: tgtDur > srcDur + 0.2
        ? 'Source shorter than target (kept original length)'
        : 'Full source clip kept',
      isShorterThanTarget: tgtDur > srcDur + 0.2
    };
  }

  const removeLen = srcDur - tgtDur;
  const safeCurve = curve.length > 0 ? curve : new Array(Math.max(1, Math.ceil(srcDur))).fill(0.5);
  const avgEnergy = (start, end) => {
    const a = Math.max(0, Math.floor(start));
    const b = Math.min(safeCurve.length, Math.ceil(end));
    if (b <= a) return 0.5;
    let sum = 0;
    for (let i = a; i < b; i++) sum += safeCurve[i];
    return sum / (b - a);
  };

  // Option A: Drop quiet tail [srcDur - removeLen, srcDur]
  const tailScore = avgEnergy(srcDur - removeLen, srcDur);
  // Option B: Drop quiet head [0, removeLen]
  const headScore = avgEnergy(0, removeLen);

  // Option C: Drop lowest-energy interior pause [cutS, cutS + removeLen] (only when removeLen <= 10s & leaves >= 2.5s each side)
  let bestMid = null;
  if (srcDur >= removeLen + 5.0 && removeLen >= 1.0 && removeLen <= 12.0) {
    const step = 0.5;
    for (let cutS = 2.5; cutS <= srcDur - removeLen - 2.5; cutS += step) {
      const score = avgEnergy(cutS, cutS + removeLen);
      if (!bestMid || score < bestMid.score) {
        bestMid = { start: cutS, end: cutS + removeLen, score };
      }
    }
  }

  // Strongly prefer contiguous head/tail cut unless interior dead pause is clearly quieter (> 0.08 lower energy)
  const bestEdge = headScore <= tailScore
    ? { type: 'head', start: 0, end: removeLen, score: headScore }
    : { type: 'tail', start: srcDur - removeLen, end: srcDur, score: tailScore };

  if (bestMid && bestMid.score + 0.08 < bestEdge.score) {
    const cs = Number(bestMid.start.toFixed(2));
    const ce = Number((bestMid.start + removeLen).toFixed(2));
    return {
      segments: [
        { start: 0, end: cs },
        { start: ce, end: Number(srcDur.toFixed(2)) }
      ],
      removedRanges: [{ start: cs, end: ce }],
      outputDuration: Number(tgtDur.toFixed(2)),
      strategy: `Smart cut removed ${removeLen.toFixed(1)}s dead pause (${cs.toFixed(1)}–${ce.toFixed(1)}s)`,
      isShorterThanTarget: false
    };
  }

  if (bestEdge.type === 'head') {
    const trimS = Number(removeLen.toFixed(2));
    return {
      segments: [{ start: trimS, end: Number(srcDur.toFixed(2)) }],
      removedRanges: [{ start: 0, end: trimS }],
      outputDuration: Number((srcDur - trimS).toFixed(2)),
      strategy: `Trimmed ${trimS.toFixed(1)}s slow intro to keep action`,
      isShorterThanTarget: false
    };
  }

  const endT = Number(tgtDur.toFixed(2));
  return {
    segments: [{ start: 0, end: endT }],
    removedRanges: [{ start: endT, end: Number(srcDur.toFixed(2)) }],
    outputDuration: endT,
    strategy: `Trimmed ${removeLen.toFixed(1)}s quiet outro for exact ${endT.toFixed(1)}s`,
    isShorterThanTarget: false
  };
}

/**
 * Generates contextual non-dialogue action captions aligned strictly to detected peak moments.
 * Explicitly labeled as 'action' callouts so users know these are NOT invented speech.
 */
export function buildContextualActionCues(curve = [], segments = [], styleId = 'sports') {
  const bank = styleId === 'sports'
    ? ['GAME ON', 'KEY MOMENT', 'WATCH THIS', 'BIG MOVE', 'CLUTCH FINISH']
    : styleId === 'documentary'
      ? ['The buildup', 'Turning point', 'Crucial moment', 'Watch closely', 'The outcome']
      : ['HERE IT GOES', 'WAIT FOR IT', 'LOOK AT THAT', 'UNREAL', 'THE FINISH'];

  const totalOut = segments.reduce((sum, s) => sum + (s.end - s.start), 0);
  if (totalOut < 4) return [];

  // Map output timeline energy peaks
  const peaks = [];
  let cursor = 0;
  for (const seg of segments) {
    const segLen = seg.end - seg.start;
    for (let rel = 0; rel < segLen; rel += 1) {
      const absIdx = Math.min(curve.length - 1, Math.floor(seg.start + rel));
      peaks.push({ outT: cursor + rel, val: curve[absIdx] ?? 0.3 });
    }
    cursor += segLen;
  }

  peaks.sort((a, b) => b.val - a.val);
  const chosen = [];
  for (const p of peaks) {
    if (p.outT < 3.0 || p.outT > totalOut - 1.8) continue; // Keep clear of opening hook
    if (chosen.some((c) => Math.abs(c.outT - p.outT) < 5.0)) continue;
    chosen.push(p);
    if (chosen.length >= 3) break;
  }

  chosen.sort((a, b) => a.outT - b.outT);
  if (!chosen.length) {
    return [{ start: Number(Math.min(3.2, totalOut * 0.35).toFixed(1)), end: Number(Math.min(totalOut, Math.min(3.2, totalOut * 0.35) + 2.0).toFixed(1)), text: bank[1], kind: 'action' }];
  }

  return chosen.map((p, i) => ({
    start: Number(p.outT.toFixed(1)),
    end: Number(Math.min(totalOut, p.outT + 2.0).toFixed(1)),
    text: bank[i === chosen.length - 1 ? 4 : Math.min(bank.length - 2, i)],
    kind: 'action'
  }));
}

/**
 * Computes top peak timestamps relative to the final edited output timeline (for optional highlight SFX).
 */
export function getHighlightPeakTimesInOutput(curve = [], segments = [], maxHits = 2) {
  const totalOut = segments.reduce((sum, s) => sum + (s.end - s.start), 0);
  if (totalOut < 6 || !curve.length) return [];

  const samples = [];
  let cursor = 0;
  for (const seg of segments) {
    const segLen = seg.end - seg.start;
    for (let rel = 0; rel < segLen; rel += 1) {
      const idx = Math.min(curve.length - 1, Math.floor(seg.start + rel));
      samples.push({ outT: cursor + rel, val: curve[idx] ?? 0 });
    }
    cursor += segLen;
  }
  samples.sort((a, b) => b.val - a.val);
  const hits = [];
  for (const s of samples) {
    if (s.outT < 4.2 || s.outT > totalOut - 1.5) continue;
    if (hits.some((h) => Math.abs(h - s.outT) < 6.0)) continue;
    hits.push(Number(s.outT.toFixed(2)));
    if (hits.length >= maxHits) break;
  }
  return hits.sort((a, b) => a - b);
}

/**
 * Draws the energy curve showing kept segments (orange), removed dead time (striped dark), and playhead.
 */
export function drawEnergyCurve(canvas, curve, duration, segments = [], playheadTime = 0) {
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

  ctx.fillStyle = '#121417';
  ctx.fillRect(0, 0, w, h);

  const safeDur = Math.max(1, duration || 1);
  const isKept = (t) => segments.some((s) => t >= s.start && t <= s.end);

  // Kept region highlight bands
  for (const seg of segments) {
    const sx = (seg.start / safeDur) * w;
    const sw = Math.max(3, ((seg.end - seg.start) / safeDur) * w);
    ctx.fillStyle = 'rgba(255, 90, 38, 0.14)';
    ctx.fillRect(sx, 0, sw, h);
  }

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
    ctx.fillStyle = isKept(t) ? '#ff5a26' : 'rgba(130, 138, 152, 0.24)';
    const y = h - 8 - bh;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(x, y, barW, bh, 2) : ctx.rect(x, y, barW, bh);
    ctx.fill();
  }

  // Kept segment borders
  ctx.fillStyle = '#ffb020';
  for (const seg of segments) {
    const sx = (seg.start / safeDur) * w;
    const ex = Math.min(w - 2, (seg.end / safeDur) * w - 2);
    ctx.fillRect(sx, 0, 2, h);
    ctx.fillRect(ex, 0, 2, h);
  }

  // Playhead
  const px = clamp((playheadTime / safeDur) * w, 0, w - 1.5);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(px, 0, 1.5, h);
}
