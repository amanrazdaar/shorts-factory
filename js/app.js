// Shorts Factory — Main Android-first app controller

import { STYLE_LIST, getStyle } from './styles.js';
import { analyzeVideoHighlights, drawEnergyCurve } from './analyzer.js';
import { extractClipAudioFromFile, blobToFloat32Audio16k, transcribeAudio16k, detectWebGPU } from './transcriber.js';
import { generateBuiltInMusic } from './music.js';
import { buildSrt, chunkCuesForStyle } from './ass.js';
import { generateHookFromTranscript, generateYouTubeMetadata } from './metadata.js';
import {
  renderShortWithFFmpeg,
  extractWavSliceWithFFmpeg,
  generateDemoMp4,
  cancelFFmpeg,
  isMultiThreadSupported
} from './ffmpeg-engine.js';

const $ = (id) => document.getElementById(id);

const state = {
  step: 1,
  file: null,
  objectUrl: null,
  videoMeta: { width: 0, height: 0, duration: 0, hasAudio: true },
  targetDuration: 28,
  clipStart: 0,
  clipEnd: 28,
  analysis: null, // { curve, moments, hasAudio, skippedReason }
  selectedMomentId: null,
  cues: [], // [{ start, end, text }] relative to clip start
  styleId: 'viral',
  framing: 'crop',
  hookText: 'WAIT FOR THIS MOMENT',
  showHook: true,
  showCaptions: true,
  musicMode: 'builtin', // 'none' | 'builtin' | 'custom'
  customMusicFile: null,
  musicVolume: 0.22,
  duckMusic: true,
  resolution: '1080',
  useMultiThread: false,
  rendering: false,
  renderStartMs: 0,
  outputBlob: null,
  outputUrl: null,
  lastCommand: '',
  logs: [],
  wakeLock: null,
  previewAudio: null
};

// Utilities
function fmtSec(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function fmtBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2300);
}

async function copyText(text, label = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast(label);
  }
}

function appendLog(line) {
  state.logs.push(line);
  if (state.logs.length > 220) state.logs.shift();
  const box = $('ffmpeg-logs');
  box.textContent = state.logs.join('\n');
  box.scrollTop = box.scrollHeight;
  $('log-count').textContent = `${state.logs.length} lines`;
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      state.wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch {
    state.wakeLock = null;
  }
}

async function releaseWakeLock() {
  if (state.wakeLock) {
    try { await state.wakeLock.release(); } catch {}
    state.wakeLock = null;
  }
}

// Service Worker Registration
function initServiceWorker() {
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

// Device Diagnostics
async function initDiagnostics() {
  const mem = navigator.deviceMemory || null;
  const cores = navigator.hardwareConcurrency || null;
  const isolated = isMultiThreadSupported();
  const hasWebGpu = await detectWebGPU();
  const hasWakeLock = 'wakeLock' in navigator;
  let storageStr = 'Unavailable';
  try {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      storageStr = `${((est.quota || 0) / 1073741824).toFixed(1)} GB quota`;
    }
  } catch {}

  const dot = $('diag-dot');
  const label = $('diag-label');
  if (isolated) {
    dot.classList.remove('warn');
    label.textContent = mem ? `${mem}GB · MT` : 'MT Ready';
  } else {
    dot.classList.add('warn');
    label.textContent = mem ? `${mem}GB · ST` : 'ST Mode';
  }

  $('mt-support-text').textContent = isolated
    ? 'Cross-origin isolated (fast multi-core ready)'
    : 'Single-thread active (host needs COOP/COEP for MT)';
  $('toggle-mt').disabled = !isolated;
  if (!isolated) {
    $('toggle-mt').checked = false;
    state.useMultiThread = false;
  }
  updateEngineBadge();

  const cells = [
    { k: 'Estimated RAM', v: mem ? `${mem} GB` : 'Hidden by browser' },
    { k: 'CPU Cores', v: cores ? `${cores} threads` : 'Unknown' },
    { k: 'FFmpeg Mode', v: isolated ? 'MT + ST Ready' : 'Single-Thread (ST)' },
    { k: 'SharedArrayBuffer', v: isolated ? 'Enabled' : 'Disabled' },
    { k: 'WebGPU', v: hasWebGpu ? 'Available' : 'WASM fallback' },
    { k: 'Wake Lock', v: hasWakeLock ? 'Supported' : 'Manual screen-on' },
    { k: 'Browser Storage', v: storageStr },
    { k: 'Input Streaming', v: 'WORKERFS zero-copy' }
  ];

  $('diag-grid').innerHTML = cells
    .map((c) => `<div class="diag-cell"><div class="k">${c.k}</div><div class="v">${c.v}</div></div>`)
    .join('');

  const advice = $('diag-advice');
  if (mem && mem <= 4) {
    advice.className = 'notice-bar warn';
    advice.innerHTML = '<span><strong>4 GB or less RAM detected:</strong> Use <strong>720p Safe Mode</strong> and single-thread FFmpeg for rock-solid exports without tab crashes.</span>';
  } else {
    advice.className = 'notice-bar ok';
    advice.innerHTML = '<span><strong>Good to go:</strong> Your device can render <strong>1080p MP4 Shorts</strong> locally. Keep clips under 100 MB for the fastest workflow.</span>';
  }
}

function updateEngineBadge() {
  $('export-engine-badge').textContent = state.useMultiThread ? 'FFmpeg.wasm MT' : 'FFmpeg.wasm ST';
}

// Step Navigation
function goToStep(step) {
  if (step > 1 && !state.file) {
    showToast('Upload or generate a video first');
    return;
  }
  state.step = Math.max(1, Math.min(4, step));

  document.querySelectorAll('.panel').forEach((p, idx) => {
    p.classList.toggle('active', idx + 1 === state.step);
  });

  document.querySelectorAll('.step-tab').forEach((tab) => {
    const n = Number(tab.dataset.step);
    tab.disabled = n > 1 && !state.file;
    tab.classList.toggle('active', n === state.step);
    tab.classList.toggle('done', n < state.step && Boolean(state.file));
  });

  // Move live 9:16 preview stage into active Step 2 or Step 3
  const stageCard = $('live-stage-card');
  if (state.step === 2) {
    $('stage-slot-2').appendChild(stageCard);
    redrawCurve();
  } else if (state.step === 3) {
    $('stage-slot-3').appendChild(stageCard);
  } else {
    $('stage-parking').appendChild(stageCard);
    pauseStage();
  }

  $('back-btn').disabled = state.step === 1;
  const nextBtn = $('next-btn');
  if (!state.file) {
    nextBtn.disabled = true;
    nextBtn.textContent = 'Select an MP4 to continue';
  } else if (state.step === 1) {
    nextBtn.disabled = false;
    nextBtn.textContent = 'Continue to Analyze →';
  } else if (state.step === 2) {
    nextBtn.disabled = false;
    nextBtn.textContent = 'Continue to Style & Audio →';
  } else if (state.step === 3) {
    nextBtn.disabled = false;
    nextBtn.textContent = 'Continue to Export →';
    refreshMetadataUI();
    updateExportSummary();
  } else {
    nextBtn.disabled = state.rendering;
    nextBtn.textContent = state.outputBlob ? 'Render Again' : 'Render Vertical MP4';
    refreshMetadataUI();
    updateExportSummary();
  }

  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// File Loading
async function loadVideoFile(file) {
  if (!file) return;
  if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
  if (state.outputUrl) {
    URL.revokeObjectURL(state.outputUrl);
    state.outputUrl = null;
    state.outputBlob = null;
    $('output-card').style.display = 'none';
  }

  state.file = file;
  state.objectUrl = URL.createObjectURL(file);
  state.analysis = null;
  state.selectedMomentId = null;
  state.cues = [];

  const thumb = $('file-thumb');
  const stageVid = $('stage-video');
  const stageBg = $('stage-bg-video');
  thumb.src = state.objectUrl;
  stageVid.src = state.objectUrl;
  stageBg.src = state.objectUrl;

  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    stageVid.addEventListener('loadedmetadata', finish, { once: true });
    stageVid.addEventListener('error', finish, { once: true });
    setTimeout(finish, 4000);
  });

  const dur = Math.max(1, Number(stageVid.duration) || 12);
  const w = stageVid.videoWidth || 1280;
  const h = stageVid.videoHeight || 720;
  state.videoMeta = { width: w, height: h, duration: dur, hasAudio: true };

  // Set default clip window
  state.clipStart = 0;
  state.clipEnd = Math.min(dur, state.targetDuration);
  syncTrimSliders();

  // Populate summary UI
  $('file-name-text').textContent = file.name;
  const sizeMB = file.size / 1048576;
  const ramClass = sizeMB <= 60 ? 'ok' : sizeMB <= 150 ? 'warn' : 'warn';
  $('file-stats-row').innerHTML = `
    <span class="stat-tag">${w}×${h}</span>
    <span class="stat-tag">${dur.toFixed(1)}s</span>
    <span class="stat-tag ${ramClass}">${fmtBytes(file.size)}</span>
  `;

  const notice = $('file-ram-notice');
  if (sizeMB > 140) {
    notice.style.display = 'flex';
    notice.className = 'notice-bar warn';
    notice.innerHTML = '<span><strong>Large file detected:</strong> Will stream via zero-copy <code>WORKERFS</code>. Recommend <strong>720p Safe Mode</strong> if your phone has ≤ 6 GB RAM.</span>';
  } else {
    notice.style.display = 'flex';
    notice.className = 'notice-bar ok';
    notice.innerHTML = '<span>Ready for local highlight detection, Whisper captions, and FFmpeg MP4 export.</span>';
  }

  $('file-summary-card').style.display = 'block';
  $('dropzone').style.display = 'none';

  // Enable step tabs
  document.querySelectorAll('.step-tab').forEach((t) => { t.disabled = false; });
  $('next-btn').disabled = false;
  $('next-btn').textContent = 'Continue to Analyze →';

  // Auto-seed starter cue info & metadata
  $('moments-list').innerHTML = '';
  $('analyze-note').style.display = 'none';
  renderCueList();
  applyStageStyle();
  seekStageTo(0);
  refreshMetadataUI();
  updateExportSummary();
  showToast('Video loaded locally');
}

function clearVideo() {
  pauseStage();
  if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
  state.file = null;
  state.objectUrl = null;
  state.analysis = null;
  state.cues = [];
  $('video-input').value = '';
  $('file-summary-card').style.display = 'none';
  $('dropzone').style.display = 'flex';
  goToStep(1);
}

// Stage Preview Playback & Live Overlays
function pauseStage() {
  $('stage-video').pause();
  $('stage-bg-video').pause();
  $('stage-frame').classList.remove('playing');
  $('play-icon-svg').innerHTML = '<polygon points="6 4 20 12 6 20 6 4"/>';
  if (state.previewAudio) {
    state.previewAudio.pause();
  }
}

function toggleStagePlay() {
  const vid = $('stage-video');
  const bg = $('stage-bg-video');
  if (vid.paused) {
    if (vid.currentTime < state.clipStart || vid.currentTime >= state.clipEnd - 0.15) {
      vid.currentTime = state.clipStart;
      bg.currentTime = state.clipStart;
    }
    vid.play().catch(() => {});
    if (state.framing === 'blur') bg.play().catch(() => {});
    $('stage-frame').classList.add('playing');
    $('play-icon-svg').innerHTML = '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
  } else {
    pauseStage();
  }
}

function seekStageTo(relSec) {
  const clipDur = Math.max(0.5, state.clipEnd - state.clipStart);
  const clamped = Math.max(0, Math.min(clipDur, relSec));
  const abs = state.clipStart + clamped;
  $('stage-video').currentTime = abs;
  $('stage-bg-video').currentTime = abs;
  $('stage-scrubber').value = clamped.toFixed(1);
  $('stage-pos-label').textContent = `${clamped.toFixed(1)}s`;
  updateStageOverlays(clamped);
}

function applyStageStyle() {
  const style = getStyle(state.styleId);
  const vid = $('stage-video');
  const bg = $('stage-bg-video');

  vid.style.filter = style.cssFilter;
  vid.classList.toggle('fit-blur', state.framing === 'blur');
  bg.classList.toggle('visible', state.framing === 'blur');
  $('stage-vignette').style.opacity = String(style.vignetteOpacity);

  const hookInner = $('stage-hook-text');
  hookInner.style.background = style.accentBg;
  hookInner.style.color = style.accentInk;
  hookInner.textContent = style.captionUpper ? state.hookText.toUpperCase() : state.hookText;

  $('builtin-music-label').textContent = `${style.name} CC0 score (${style.musicMood})`;
  renderStyleCards();
  updateStageOverlays(Math.max(0, ($('stage-video').currentTime || 0) - state.clipStart));
}

function updateStageOverlays(relSec) {
  const clipDur = Math.max(0.5, state.clipEnd - state.clipStart);
  const style = getStyle(state.styleId);
  $('stage-timecode').textContent = `${fmtSec(relSec)} / ${fmtSec(clipDur)}`;

  // Opening hook shown first 3.2 seconds
  const hookEl = $('stage-hook');
  const showHookNow = state.showHook && state.hookText.trim() && relSec <= 3.2;
  hookEl.style.opacity = showHookNow ? '1' : '0';
  hookEl.style.transform = showHookNow ? 'translateY(0)' : 'translateY(-6px)';

  // Live synced caption cue
  const capEl = $('stage-captions');
  if (!state.showCaptions || !state.cues.length) {
    capEl.innerHTML = '';
    return;
  }
  const chunked = chunkCuesForStyle(state.cues, style.wordsPerCue);
  const active = chunked.find((c) => relSec >= c.start && relSec <= c.end);
  if (!active) {
    capEl.innerHTML = '';
    return;
  }
  const display = style.captionUpper ? active.text.toUpperCase() : active.text;
  if (style.id === 'documentary') {
    capEl.innerHTML = `<span class="cap-pill" style="background:rgba(16,18,22,0.82); color:#f3f1ec;">${escapeHtml(display)}</span>`;
  } else {
    const words = display.split(' ');
    let idx = words.length - 1;
    let maxLen = 0;
    words.forEach((w, i) => {
      const len = w.replace(/[^A-Z0-9]/gi, '').length;
      if (len > maxLen) { maxLen = len; idx = i; }
    });
    const html = words
      .map((w, i) => (i === idx ? `<span style="color:${style.accentHex}">${escapeHtml(w)}</span>` : escapeHtml(w)))
      .join(' ');
    capEl.innerHTML = html;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

// Trim Sliders & Waveform
function syncTrimSliders() {
  const dur = Math.max(1, state.videoMeta.duration);
  const sEl = $('start-slider');
  const eEl = $('end-slider');
  sEl.max = String(Math.max(0, dur - 1));
  eEl.max = String(dur);
  sEl.value = String(state.clipStart);
  eEl.value = String(state.clipEnd);

  const clipLen = Math.max(0.5, state.clipEnd - state.clipStart);
  $('start-val').textContent = `${state.clipStart.toFixed(1)}s`;
  $('end-val').textContent = `${state.clipEnd.toFixed(1)}s`;
  $('clip-len-badge').textContent = `Clip: ${clipLen.toFixed(1)}s`;
  $('clip-len-badge').className = clipLen >= 24 && clipLen <= 31 ? 'stat-tag ok' : 'stat-tag';
  $('stage-scrubber').max = String(clipLen.toFixed(1));
  redrawCurve();
  updateExportSummary();
}

function redrawCurve() {
  const canvas = $('energy-canvas');
  if (!state.analysis?.curve) {
    const fallback = Array.from({ length: 48 }, (_, i) => 0.25 + 0.15 * Math.sin(i * 0.45));
    drawEnergyCurve(canvas, fallback, state.videoMeta.duration || 30, state.clipStart, state.clipEnd, $('stage-video').currentTime || 0);
    return;
  }
  drawEnergyCurve(
    canvas,
    state.analysis.curve,
    state.videoMeta.duration,
    state.clipStart,
    state.clipEnd,
    $('stage-video').currentTime || 0
  );
}

// Highlight Analysis
async function runHighlightAnalysis() {
  if (!state.file) return;
  const btn = $('analyze-btn');
  btn.disabled = true;
  $('analyze-progress-wrap').style.display = 'flex';

  try {
    const result = await analyzeVideoHighlights({
      file: state.file,
      objectUrl: state.objectUrl,
      duration: state.videoMeta.duration,
      targetDuration: state.targetDuration,
      onProgress: (text, pct) => {
        $('analyze-status-text').textContent = text;
        $('analyze-progress-fill').style.width = `${Math.round(pct * 100)}%`;
        $('analyze-pct-text').textContent = `${Math.round(pct * 100)}%`;
      }
    });

    state.analysis = result;
    state.videoMeta.hasAudio = result.hasAudio;

    const note = $('analyze-note');
    if (result.skippedReason) {
      note.style.display = 'flex';
      note.className = 'notice-bar warn';
      note.innerHTML = `<span>${escapeHtml(result.skippedReason)}</span>`;
    } else {
      note.style.display = 'flex';
      note.className = 'notice-bar ok';
      note.innerHTML = `<span>Detected <strong>${result.moments.length}</strong> highlight moment${result.moments.length === 1 ? '' : 's'} using audio peaks &amp; scene motion.</span>`;
    }

    if (result.moments.length > 0) {
      selectMoment(result.moments[0]);
    }
    renderMomentsList();
    redrawCurve();
    showToast('Best moment auto-selected');
  } catch (err) {
    showToast(`Analysis error: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
}

function selectMoment(m) {
  state.selectedMomentId = m.id;
  state.clipStart = Number(m.start.toFixed(1));
  state.clipEnd = Number(Math.min(state.videoMeta.duration, m.end).toFixed(1));
  $('peak-badge').textContent = `Peak: ${fmtSec(m.peakTime)} · ${m.score}/99`;
  syncTrimSliders();
  seekStageTo(0);
  renderMomentsList();
  // Auto-update hook when no transcript yet
  if (!state.cues.length) {
    state.hookText = generateHookFromTranscript([], state.styleId, m);
    $('hook-input').value = state.hookText;
    applyStageStyle();
  }
}

function renderMomentsList() {
  const list = $('moments-list');
  const moments = state.analysis?.moments || [];
  list.innerHTML = moments.map((m) => `
    <button type="button" class="moment-item ${m.id === state.selectedMomentId ? 'selected' : ''}" data-moment="${m.id}">
      <div>
        <strong>${escapeHtml(m.label)}</strong>
        <span>${fmtSec(m.start)} – ${fmtSec(m.end)} · ${escapeHtml(m.reason)}</span>
      </div>
      <div class="score-badge">${m.score}</div>
    </button>
  `).join('');

  list.querySelectorAll('.moment-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = moments.find((x) => x.id === btn.dataset.moment);
      if (m) selectMoment(m);
    });
  });
}

// Whisper Transcription
async function runTranscription() {
  if (!state.file) return;
  const btn = $('transcribe-btn');
  const errBox = $('whisper-error');
  btn.disabled = true;
  errBox.style.display = 'none';
  $('whisper-progress-wrap').style.display = 'flex';

  const clipDur = Math.max(1, state.clipEnd - state.clipStart);
  const updateP = (txt, pct) => {
    $('whisper-status-text').textContent = txt;
    $('whisper-progress-fill').style.width = `${Math.round(pct * 100)}%`;
    $('whisper-pct-text').textContent = `${Math.round(pct * 100)}%`;
  };

  try {
    updateP('Extracting 16 kHz mono audio...', 0.04);
    let audio16k;
    try {
      audio16k = await extractClipAudioFromFile(state.file, state.clipStart, state.clipEnd);
    } catch {
      updateP('Using FFmpeg audio fallback...', 0.06);
      const wavBlob = await extractWavSliceWithFFmpeg(state.file, state.clipStart, clipDur, {
        onLog: appendLog
      });
      audio16k = await blobToFloat32Audio16k(wavBlob);
    }

    const res = await transcribeAudio16k(audio16k, {
      clipDuration: clipDur,
      onProgress: updateP
    });

    if (!res.cues.length) {
      throw new Error('No English speech detected in this clip. You can add manual caption lines below.');
    }

    state.cues = res.cues;
    state.hookText = generateHookFromTranscript(state.cues, state.styleId, null);
    $('hook-input').value = state.hookText;
    renderCueList();
    applyStageStyle();
    refreshMetadataUI();
    showToast(`Generated ${state.cues.length} caption lines`);
  } catch (err) {
    errBox.style.display = 'flex';
    errBox.innerHTML = `<span>${escapeHtml(err?.message || String(err))}</span>`;
  } finally {
    btn.disabled = false;
  }
}

function renderCueList() {
  const list = $('cue-list');
  $('cue-count-text').textContent = `${state.cues.length} caption line${state.cues.length === 1 ? '' : 's'}`;
  $('download-srt-btn').style.display = state.cues.length ? 'inline-flex' : 'none';

  if (!state.cues.length) {
    list.innerHTML = '<div class="section-meta" style="text-align:center; padding: 10px 0;">No captions yet. Tap <strong>Generate Captions</strong> (Whisper AI) or <strong>+ Add Line</strong>.</div>';
    return;
  }

  list.innerHTML = state.cues.map((c, idx) => `
    <div class="cue-row">
      <div class="cue-time">${c.start.toFixed(1)}–${c.end.toFixed(1)}s</div>
      <input type="text" class="cue-input" data-cue-idx="${idx}" value="${escapeHtml(c.text)}" aria-label="Caption line ${idx + 1}">
      <button type="button" class="cue-del" data-del-idx="${idx}" aria-label="Delete caption line ${idx + 1}">✕</button>
    </div>
  `).join('');

  list.querySelectorAll('.cue-input').forEach((inp) => {
    inp.addEventListener('input', (e) => {
      const i = Number(e.target.dataset.cueIdx);
      if (state.cues[i]) {
        state.cues[i].text = e.target.value;
        updateStageOverlays(Math.max(0, ($('stage-video').currentTime || 0) - state.clipStart));
      }
    });
  });

  list.querySelectorAll('.cue-del').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const i = Number(e.target.dataset.delIdx);
      state.cues.splice(i, 1);
      renderCueList();
      applyStageStyle();
    });
  });
}

// Style Cards
function renderStyleCards() {
  const grid = $('style-grid');
  grid.innerHTML = STYLE_LIST.map((s) => `
    <button type="button" class="style-card ${state.styleId === s.id ? 'selected' : ''}" data-style="${s.id}">
      <div class="style-swatch" style="background:${s.swatchBg}; color:${s.swatchText};">${s.swatchLabel}</div>
      <div class="style-info">
        <div class="style-name">
          <span>${s.name}</span>
          ${state.styleId === s.id ? '<span style="font-size:11px; color:var(--accent); font-family:var(--font-mono);">ACTIVE</span>' : ''}
        </div>
        <p class="style-desc">${escapeHtml(s.tagline)}</p>
        <div class="style-tags">
          ${s.tags.map((t) => `<span class="mini-tag">${escapeHtml(t)}</span>`).join('')}
        </div>
      </div>
    </button>
  `).join('');

  grid.querySelectorAll('.style-card').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.styleId = btn.dataset.style;
      const st = getStyle(state.styleId);
      state.musicVolume = st.musicDefaultVol;
      $('music-vol').value = String(Math.round(st.musicDefaultVol * 100));
      $('music-vol-val').textContent = `${Math.round(st.musicDefaultVol * 100)}%`;
      applyStageStyle();
      refreshMetadataUI();
      updateExportSummary();
    });
  });
}

// Music Preview
async function togglePreviewMusic() {
  const btn = $('preview-music-btn');
  if (state.previewAudio && !state.previewAudio.paused) {
    state.previewAudio.pause();
    btn.textContent = 'Preview Beat';
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Generating...';
  try {
    const style = getStyle(state.styleId);
    const blob = await generateBuiltInMusic(style.musicMood, 10);
    const url = URL.createObjectURL(blob);
    state.previewAudio = new Audio(url);
    state.previewAudio.volume = Math.min(1, state.musicVolume * 1.6);
    state.previewAudio.addEventListener('ended', () => { btn.textContent = 'Preview Beat'; });
    await state.previewAudio.play();
    btn.textContent = 'Stop Preview';
  } catch (err) {
    showToast('Could not preview audio');
    btn.textContent = 'Preview Beat';
  } finally {
    btn.disabled = false;
  }
}

// Export Summary & Metadata
function updateExportSummary() {
  const clipDur = Math.max(0.5, state.clipEnd - state.clipStart);
  const style = getStyle(state.styleId);
  const resText = state.resolution === '1080' ? '1080×1920' : '720×1280';
  const musicText = state.musicMode === 'none'
    ? 'Original audio'
    : state.musicMode === 'builtin'
      ? `Orig + ${style.name} CC0`
      : (state.customMusicFile ? 'Orig + custom track' : 'Original audio');

  $('export-summary-tags').innerHTML = `
    <span class="stat-tag ok">${resText} MP4</span>
    <span class="stat-tag">${clipDur.toFixed(1)}s</span>
    <span class="stat-tag">${style.name}</span>
    <span class="stat-tag">${state.framing === 'blur' ? 'Blur Fill' : 'Center Crop'}</span>
    <span class="stat-tag">${state.showCaptions && state.cues.length ? `${state.cues.length} subs` : 'No subs'}</span>
    <span class="stat-tag">${musicText}</span>
  `;
}

function refreshMetadataUI() {
  const clipDur = Math.max(1, state.clipEnd - state.clipStart);
  const meta = generateYouTubeMetadata({
    cues: state.cues,
    styleId: state.styleId,
    hookText: state.hookText,
    filename: state.file?.name || '',
    duration: clipDur,
    startSec: state.clipStart
  });

  $('meta-titles').innerHTML = meta.titles
    .map((t) => `<button type="button" class="title-option" data-copy="${escapeHtml(t)}"><span>${escapeHtml(t)}</span><span class="section-meta">Copy</span></button>`)
    .join('');

  $('meta-titles').querySelectorAll('.title-option').forEach((btn) => {
    btn.addEventListener('click', () => copyText(btn.dataset.copy, 'Title copied'));
  });

  $('meta-description').value = meta.description;
  $('meta-hashtags').innerHTML = meta.hashtags
    .map((tag) => `<span class="stat-tag">${escapeHtml(tag)}</span>`)
    .join('');
}

// FFmpeg Render Pipeline
async function runRender() {
  if (!state.file || state.rendering) return;
  pauseStage();

  state.rendering = true;
  state.renderStartMs = Date.now();
  state.logs = [];
  $('ffmpeg-logs').textContent = '';
  $('log-count').textContent = '0 lines';
  $('render-error').style.display = 'none';
  $('output-card').style.display = 'none';
  $('render-btn').disabled = true;
  $('next-btn').disabled = true;
  $('cancel-render-btn').style.display = 'inline-flex';
  $('render-progress-wrap').style.display = 'flex';
  $('render-progress-fill').style.width = '2%';
  $('render-pct-text').textContent = '2%';

  await requestWakeLock();

  const clipDur = Math.max(1, state.clipEnd - state.clipStart);
  const style = getStyle(state.styleId);

  try {
    let musicBlob = null;
    if (state.musicMode === 'builtin') {
      $('render-status-text').textContent = 'Synthesizing CC0 background beat...';
      musicBlob = await generateBuiltInMusic(style.musicMood, Math.ceil(clipDur + 1));
    } else if (state.musicMode === 'custom' && state.customMusicFile) {
      musicBlob = state.customMusicFile;
    }

    const result = await renderShortWithFFmpeg({
      file: state.file,
      startSec: state.clipStart,
      durationSec: clipDur,
      styleId: state.styleId,
      framing: state.framing,
      resolution: state.resolution,
      cues: state.cues,
      hookText: state.hookText,
      showCaptions: state.showCaptions,
      showHook: state.showHook,
      hasSourceAudio: state.videoMeta.hasAudio,
      musicBlob,
      musicVolume: state.musicVolume,
      duckMusic: state.duckMusic,
      useMultiThread: state.useMultiThread,
      onStatus: (text, pct) => {
        $('render-status-text').textContent = text;
        if (pct != null) {
          const p = Math.round(pct * 100);
          $('render-progress-fill').style.width = `${p}%`;
          $('render-pct-text').textContent = `${p}%`;
        }
      },
      onProgress: (pct) => {
        const p = Math.max(1, Math.min(99, Math.round(pct * 100)));
        $('render-progress-fill').style.width = `${p}%`;
        $('render-pct-text').textContent = `${p}%`;
        const elapsed = (Date.now() - state.renderStartMs) / 1000;
        if (pct > 0.16 && elapsed > 2) {
          const estTotal = elapsed / pct;
          const rem = Math.max(1, Math.round(estTotal - elapsed));
          $('render-eta-text').textContent = `Elapsed ${Math.round(elapsed)}s · ~${rem}s remaining`;
        }
      },
      onLog: appendLog
    });

    if (state.outputUrl) URL.revokeObjectURL(state.outputUrl);
    state.outputBlob = result.blob;
    state.outputUrl = URL.createObjectURL(result.blob);
    state.lastCommand = result.command;

    const outName = `shorts-${state.styleId}-${result.height}p.mp4`;
    $('output-video').src = state.outputUrl;
    $('download-mp4-btn').href = state.outputUrl;
    $('download-mp4-btn').download = outName;
    $('output-meta-badge').textContent = `${result.width}×${result.height} · ${fmtBytes(result.sizeBytes)}`;
    $('output-card').style.display = 'block';
    $('render-eta-text').textContent = `Finished in ${((Date.now() - state.renderStartMs) / 1000).toFixed(1)}s (${result.mode.toUpperCase()})`;
    $('render-progress-fill').style.width = '100%';
    $('render-pct-text').textContent = '100%';
    showToast('Short MP4 rendered!');
  } catch (err) {
    $('render-error').style.display = 'flex';
    $('render-error').innerHTML = `<span>${escapeHtml(err?.message || String(err))}</span>`;
    $('log-details').open = true;
    showToast('Render failed — check logs');
  } finally {
    await releaseWakeLock();
    state.rendering = false;
    $('render-btn').disabled = false;
    $('next-btn').disabled = false;
    $('next-btn').textContent = state.outputBlob ? 'Render Again' : 'Render Vertical MP4';
    $('cancel-render-btn').style.display = 'none';
  }
}

async function handleShare() {
  if (!state.outputBlob) return;
  const name = $('download-mp4-btn').download || 'short-1080p.mp4';
  const file = new File([state.outputBlob], name, { type: 'video/mp4' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({
        title: 'YouTube Short',
        text: $('meta-description').value.slice(0, 120),
        files: [file]
      });
      return;
    }
  } catch (err) {
    if (err?.name === 'AbortError') return;
  }
  showToast('Direct share unavailable — use Save MP4');
}

// Generate Built-in FFmpeg Demo Clip
async function handleDemoClip() {
  const btn = $('demo-clip-btn');
  btn.disabled = true;
  $('demo-progress-wrap').style.display = 'flex';
  try {
    const file = await generateDemoMp4({
      onStatus: (t, p) => {
        $('demo-status-text').textContent = t;
        $('demo-progress-fill').style.width = `${Math.round((p || 0) * 100)}%`;
        $('demo-pct-text').textContent = `${Math.round((p || 0) * 100)}%`;
      },
      onProgress: (p) => {
        $('demo-progress-fill').style.width = `${Math.round(p * 100)}%`;
        $('demo-pct-text').textContent = `${Math.round(p * 100)}%`;
      },
      onLog: appendLog
    });
    await loadVideoFile(file);
    // Pre-populate realistic demo captions so user can preview styled ASS captions immediately
    state.cues = [
      { start: 0.4, end: 3.1, text: 'Watch how this runs locally' },
      { start: 3.3, end: 6.4, text: 'Built right inside Android Chrome' },
      { start: 6.6, end: 9.8, text: 'Real FFmpeg vertical 1080p export' },
      { start: 9.9, end: 11.8, text: 'Zero cloud fees required' }
    ];
    renderCueList();
    applyStageStyle();
    refreshMetadataUI();
    goToStep(2);
    runHighlightAnalysis();
  } catch (err) {
    showToast(`Demo failed: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
}

// Event Bindings
function bindEvents() {
  // File upload & drag/drop
  $('video-input').addEventListener('change', (e) => loadVideoFile(e.target.files?.[0]));
  $('clear-video-btn').addEventListener('click', clearVideo);
  $('demo-clip-btn').addEventListener('click', handleDemoClip);

  const dz = $('dropzone');
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    const f = e.dataTransfer?.files?.[0];
    if (f) loadVideoFile(f);
  });

  // Step navigation
  document.querySelectorAll('.step-tab').forEach((tab) => {
    tab.addEventListener('click', () => goToStep(Number(tab.dataset.step)));
  });
  $('back-btn').addEventListener('click', () => goToStep(state.step - 1));
  $('next-btn').addEventListener('click', () => {
    if (state.step < 4) goToStep(state.step + 1);
    else runRender();
  });

  // Modals
  $('diag-btn').addEventListener('click', () => $('diag-sheet').classList.add('open'));
  $('guide-btn').addEventListener('click', () => $('guide-sheet').classList.add('open'));
  document.querySelectorAll('[data-close-sheet]').forEach((btn) => {
    btn.addEventListener('click', () => $(btn.dataset.closeSheet).classList.remove('open'));
  });
  document.querySelectorAll('.sheet-backdrop').forEach((bd) => {
    bd.addEventListener('click', (e) => { if (e.target === bd) bd.classList.remove('open'); });
  });

  // Stage controls
  $('stage-play-overlay').addEventListener('click', toggleStagePlay);
  $('stage-play-btn').addEventListener('click', toggleStagePlay);
  $('stage-scrubber').addEventListener('input', (e) => seekStageTo(Number(e.target.value)));

  const vid = $('stage-video');
  vid.addEventListener('timeupdate', () => {
    if (vid.currentTime >= state.clipEnd) {
      vid.currentTime = state.clipStart;
      $('stage-bg-video').currentTime = state.clipStart;
    }
    const rel = Math.max(0, vid.currentTime - state.clipStart);
    $('stage-scrubber').value = rel.toFixed(1);
    $('stage-pos-label').textContent = `${rel.toFixed(1)}s`;
    updateStageOverlays(rel);
    if (state.step === 2) redrawCurve();
  });

  // Energy canvas tap-to-seek
  $('energy-canvas').addEventListener('click', (e) => {
    const rect = e.target.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const targetAbs = ratio * (state.videoMeta.duration || 1);
    const clipLen = Math.max(1, state.clipEnd - state.clipStart);
    const newStart = Math.max(0, Math.min(Math.max(0, state.videoMeta.duration - clipLen), targetAbs - clipLen / 2));
    state.clipStart = Number(newStart.toFixed(1));
    state.clipEnd = Number(Math.min(state.videoMeta.duration, newStart + clipLen).toFixed(1));
    syncTrimSliders();
    seekStageTo(0);
  });

  // Target duration pills
  document.querySelectorAll('.dur-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.dur-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.targetDuration = Number(btn.dataset.dur);
      state.clipEnd = Math.min(state.videoMeta.duration, state.clipStart + state.targetDuration);
      syncTrimSliders();
    });
  });

  $('start-slider').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    state.clipStart = Math.min(v, state.clipEnd - 1);
    syncTrimSliders();
    seekStageTo(0);
  });
  $('end-slider').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    state.clipEnd = Math.max(v, state.clipStart + 1);
    syncTrimSliders();
  });

  $('analyze-btn').addEventListener('click', runHighlightAnalysis);
  $('transcribe-btn').addEventListener('click', runTranscription);
  $('add-cue-btn').addEventListener('click', () => {
    const clipDur = Math.max(1, state.clipEnd - state.clipStart);
    const lastEnd = state.cues.length ? state.cues[state.cues.length - 1].end : 0;
    const s = Math.min(clipDur - 1, lastEnd);
    state.cues.push({ start: Number(s.toFixed(1)), end: Number(Math.min(clipDur, s + 2.5).toFixed(1)), text: 'New caption line' });
    renderCueList();
    applyStageStyle();
  });
  $('download-srt-btn').addEventListener('click', () => {
    const srt = buildSrt(state.cues, state.clipEnd - state.clipStart);
    const blob = new Blob([srt], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'shorts-captions.srt';
    a.click();
    showToast('SRT captions saved');
  });

  // Framing & Hook
  document.querySelectorAll('.frame-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.frame-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.framing = btn.dataset.frame;
      applyStageStyle();
      updateExportSummary();
    });
  });

  $('hook-input').value = state.hookText;
  $('hook-input').addEventListener('input', (e) => {
    state.hookText = e.target.value;
    applyStageStyle();
  });
  $('auto-hook-btn').addEventListener('click', () => {
    const activeMoment = state.analysis?.moments?.find((m) => m.id === state.selectedMomentId) || null;
    state.hookText = generateHookFromTranscript(state.cues, state.styleId, activeMoment);
    $('hook-input').value = state.hookText;
    applyStageStyle();
    refreshMetadataUI();
    showToast('Hook updated');
  });

  $('toggle-hook').addEventListener('change', (e) => { state.showHook = e.target.checked; applyStageStyle(); });
  $('toggle-captions').addEventListener('change', (e) => { state.showCaptions = e.target.checked; applyStageStyle(); updateExportSummary(); });

  // Music controls
  document.querySelectorAll('.music-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.music-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.musicMode = btn.dataset.music;
      $('builtin-music-controls').style.display = state.musicMode === 'builtin' ? 'block' : 'none';
      $('custom-music-controls').style.display = state.musicMode === 'custom' ? 'block' : 'none';
      $('music-mix-controls').style.display = state.musicMode === 'none' ? 'none' : 'block';
      updateExportSummary();
    });
  });
  $('preview-music-btn').addEventListener('click', togglePreviewMusic);
  $('music-input').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) {
      state.customMusicFile = f;
      $('custom-music-name').textContent = `Selected: ${f.name} (${fmtBytes(f.size)})`;
      updateExportSummary();
    }
  });
  $('music-vol').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    state.musicVolume = v / 100;
    $('music-vol-val').textContent = `${v}%`;
  });
  $('toggle-duck').addEventListener('change', (e) => { state.duckMusic = e.target.checked; });

  // Export controls
  document.querySelectorAll('.res-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.res-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.resolution = btn.dataset.res;
      updateExportSummary();
    });
  });
  $('toggle-mt').addEventListener('change', (e) => {
    state.useMultiThread = e.target.checked && isMultiThreadSupported();
    updateEngineBadge();
  });

  $('render-btn').addEventListener('click', runRender);
  $('cancel-render-btn').addEventListener('click', () => {
    cancelFFmpeg();
    appendLog('[cancelled] Render terminated by user.');
    showToast('Render cancelled');
  });
  $('share-mp4-btn').addEventListener('click', handleShare);
  $('copy-cmd-btn').addEventListener('click', () => copyText(state.lastCommand || 'Render once to view exact FFmpeg command', 'FFmpeg command copied'));

  // Metadata copy
  $('regen-meta-btn').addEventListener('click', () => { refreshMetadataUI(); showToast('Metadata regenerated'); });
  $('copy-desc-btn').addEventListener('click', () => copyText($('meta-description').value, 'Description copied'));
  $('copy-tags-btn').addEventListener('click', () => {
    const tags = [...$('meta-hashtags').querySelectorAll('.stat-tag')].map((el) => el.textContent).join(' ');
    copyText(tags, 'Hashtags copied');
  });

  window.addEventListener('resize', () => { if (state.step === 2) redrawCurve(); });
}

// Init
initServiceWorker();
renderStyleCards();
applyStageStyle();
initDiagnostics();
bindEvents();
