// Shorts Factory — Upgraded 8-Step Android-First App Controller
// Preserves all original working features and connects every new control directly to FFmpeg.wasm.

import { STYLE_LIST, getStyle } from './styles.js';
import {
  DEFAULT_HOOK_TEXT,
  HOOK_THEME_LIST,
  getHookTheme,
  renderHookCanvas,
  renderHookPngBytes,
  computeHookAnimState
} from './hook.js';
import {
  analyzeVideoHighlights,
  buildSmartEditPlan,
  buildContextualActionCues,
  getHighlightPeakTimesInOutput,
  drawEnergyCurve
} from './analyzer.js';
import { extractClipAudioFromFile, blobToFloat32Audio16k, transcribeAudio16k, detectWebGPU } from './transcriber.js';
import { generateBuiltInMusic, generateSfxTrack, generateHookSfxPreview } from './music.js';
import { buildSrt, chunkCuesForStyle, captionMarginVRatio } from './ass.js';
import { generateHookFromTranscript, generateYouTubeMetadata } from './metadata.js';
import {
  renderShortWithFFmpeg,
  extractWavSliceWithFFmpeg,
  generateDemoMp4,
  cancelFFmpeg,
  isMultiThreadSupported
} from './ffmpeg-engine.js';

const $ = (id) => document.getElementById(id);

const STEP_TITLES = [
  '',
  'Upload',
  'Highlights',
  'Duration',
  'Style & Crop',
  'Hook & Subs',
  'Audio',
  'Preview',
  'Export'
];

const state = {
  step: 1,
  file: null,
  objectUrl: null,
  videoMeta: { width: 0, height: 0, duration: 0, hasAudio: true },

  // Highlight analysis & duration trimming
  targetDuration: 28,
  trimMode: 'smart', // 'smart' | 'manual'
  manualStart: 0,
  manualEnd: 28,
  allowSlowExtend: false,
  analysis: null, // { curve, moments, hasAudio, deadBins, cropXNorm, skippedReason }
  selectedMomentId: null,
  editPlan: { segments: [{ start: 0, end: 28 }], removedRanges: [], outputDuration: 28, strategy: 'Full clip', isShorterThanTarget: false },

  // Style & crop
  styleId: 'sports',
  framing: 'smart', // 'smart' | 'crop' | 'blur'
  cropXNorm: 0.5,

  // Animated opening hook
  showHook: true,
  hookText: DEFAULT_HOOK_TEXT,
  hookThemeId: 'sports',
  hookPosition: 'top', // 'top' | 'center'
  hookDuration: 2.6,
  hookPreviewDataUrl: '',

  // Smart captions
  showCaptions: true,
  wordHighlight: true,
  captionPosition: 'safe-low', // 'safe-low' | 'mid-low' | 'upper-mid'
  cues: [], // [{ start, end, text, kind }]

  // 3-bus audio
  originalVolume: 1.0,
  musicMode: 'builtin', // 'none' | 'builtin' | 'custom'
  customMusicFile: null,
  musicVolume: 0.20,
  duckMusic: true,
  hookSfx: true,
  highlightSfx: false,
  sfxVolume: 0.45,

  // Export
  resolution: '1080',
  useMultiThread: false,
  rendering: false,
  renderStartMs: 0,
  outputBlob: null,
  outputUrl: null,
  lastCommand: '',
  logs: [],
  wakeLock: null,
  previewAudio: null,
  animRaf: null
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

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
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
  if (state.logs.length > 260) state.logs.shift();
  const box = $('ffmpeg-logs');
  box.textContent = state.logs.join('\n');
  box.scrollTop = box.scrollHeight;
  $('log-count').textContent = `${state.logs.length} lines`;
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) state.wakeLock = await navigator.wakeLock.request('screen');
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

function getEffectiveOutputDuration() {
  const segSum = state.editPlan.segments.reduce((sum, s) => sum + (s.end - s.start), 0);
  if (state.allowSlowExtend && segSum < state.targetDuration - 0.15) {
    return Number(Math.min(state.targetDuration, segSum * 1.5).toFixed(1));
  }
  return Number(segSum.toFixed(1));
}

// Map output timeline seconds (0..outDur) -> source video timestamp (for multi-segment live preview!)
function mapOutTimeToSource(outT) {
  let rem = Math.max(0, outT);
  for (const seg of state.editPlan.segments) {
    const len = seg.end - seg.start;
    if (rem <= len) return { abs: seg.start + rem, seg };
    rem -= len;
  }
  const last = state.editPlan.segments[state.editPlan.segments.length - 1] || { start: 0, end: state.videoMeta.duration };
  return { abs: last.end, seg: last };
}

function mapSourceTimeToOut(absT) {
  let cursor = 0;
  for (const seg of state.editPlan.segments) {
    if (absT < seg.start) return cursor;
    if (absT <= seg.end) return cursor + (absT - seg.start);
    cursor += seg.end - seg.start;
  }
  return cursor;
}

// Service Worker & Diagnostics
function initServiceWorker() {
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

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
  $('diag-grid').innerHTML = cells.map((c) => `<div class="diag-cell"><div class="k">${c.k}</div><div class="v">${c.v}</div></div>`).join('');

  const advice = $('diag-advice');
  if (mem && mem <= 4) {
    advice.className = 'notice-bar warn';
    advice.innerHTML = '<span><strong>4 GB or less RAM detected:</strong> Use <strong>720p Safe Mode</strong> and single-thread FFmpeg for reliable exports.</span>';
  } else {
    advice.className = 'notice-bar ok';
    advice.innerHTML = '<span><strong>Ready:</strong> Device can render <strong>1080p MP4 Shorts</strong> locally with animated hooks, smart cuts, and captions.</span>';
  }
}

function updateEngineBadge() {
  $('export-engine-badge').textContent = state.useMultiThread ? 'FFmpeg.wasm MT' : 'FFmpeg.wasm ST';
}

// Navigation
function goToStep(step) {
  if (step > 1 && !state.file) {
    showToast('Upload or generate a video first');
    return;
  }
  state.step = Math.max(1, Math.min(8, step));

  document.querySelectorAll('.panel').forEach((p, idx) => {
    p.classList.toggle('active', idx + 1 === state.step);
  });

  document.querySelectorAll('.step-tab').forEach((tab) => {
    const n = Number(tab.dataset.step);
    tab.disabled = n > 1 && !state.file;
    tab.classList.toggle('active', n === state.step);
    tab.classList.toggle('done', n < state.step && Boolean(state.file));
    if (n === state.step) {
      tab.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  });

  if (state.step === 2) redrawCurve();
  if (state.step === 3) refreshDurationUI();
  if (state.step === 5) refreshHookBannerPreview();
  if (state.step === 7) {
    applyStageStyle();
    seekStageTo(0);
    updatePreviewBadges();
  } else {
    pauseStage();
  }
  if (state.step === 8) {
    refreshMetadataUI();
    updateExportSummary();
  }

  $('back-btn').disabled = state.step === 1;
  const nextBtn = $('next-btn');
  if (!state.file) {
    nextBtn.disabled = true;
    nextBtn.textContent = 'Select an MP4 to continue';
  } else if (state.step < 8) {
    nextBtn.disabled = false;
    nextBtn.textContent = `Next: ${STEP_TITLES[state.step + 1]} →`;
  } else {
    nextBtn.disabled = state.rendering;
    nextBtn.textContent = state.outputBlob ? 'Render Again' : 'Render Final MP4';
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
  state.cropXNorm = 0.5;
  state.allowSlowExtend = false;
  $('toggle-slow-extend').checked = false;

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

  state.manualStart = 0;
  state.manualEnd = Number(Math.min(dur, state.targetDuration).toFixed(1));
  $('start-slider').max = String(Math.max(0, dur - 1));
  $('end-slider').max = String(dur);
  recomputeEditPlan();

  $('file-name-text').textContent = file.name;
  const sizeMB = file.size / 1048576;
  $('file-stats-row').innerHTML = `
    <span class="stat-tag">${w}×${h}</span>
    <span class="stat-tag">${dur.toFixed(1)}s</span>
    <span class="stat-tag ${sizeMB <= 90 ? 'ok' : 'warn'}">${fmtBytes(file.size)}</span>
  `;

  const notice = $('file-ram-notice');
  notice.style.display = 'flex';
  if (sizeMB > 140) {
    notice.className = 'notice-bar warn';
    notice.innerHTML = '<span><strong>Large file:</strong> Streams via zero-copy <code>WORKERFS</code>. Recommend <strong>720p Safe Mode</strong> on ≤ 6 GB RAM phones.</span>';
  } else {
    notice.className = 'notice-bar ok';
    notice.innerHTML = `<span>Detected <strong>${dur.toFixed(1)}s</strong> video. Ready for smart highlight trimming, animated hooks, and MP4 export.</span>`;
  }

  $('file-summary-card').style.display = 'block';
  $('dropzone').style.display = 'none';
  document.querySelectorAll('.step-tab').forEach((t) => { t.disabled = false; });
  $('next-btn').disabled = false;
  $('next-btn').textContent = `Next: ${STEP_TITLES[2]} →`;

  $('moments-list').innerHTML = '';
  $('analyze-note').style.display = 'none';
  $('subject-detected-row').style.display = 'none';
  renderCueList();
  refreshDurationUI();
  refreshHookBannerPreview();
  applyStageStyle();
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

// Edit Plan (exact target duration & smart dead-time removal)
function recomputeEditPlan() {
  const srcDur = state.videoMeta.duration || 28;
  state.editPlan = buildSmartEditPlan({
    curve: state.analysis?.curve || [],
    sourceDuration: srcDur,
    targetDuration: state.targetDuration,
    mode: state.trimMode,
    manualStart: state.manualStart,
    manualEnd: state.manualEnd
  });
  refreshDurationUI();
  redrawCurve();
  updateExportSummary();
}

function refreshDurationUI() {
  const srcDur = state.videoMeta.duration || 0;
  const effDur = getEffectiveOutputDuration();
  $('orig-dur-readout').textContent = srcDur ? `${srcDur.toFixed(1)}s` : '—';
  $('final-dur-readout').textContent = srcDur ? `${effDur.toFixed(1)}s` : `${state.targetDuration.toFixed(1)}s`;

  $('smart-trim-info').style.display = state.trimMode === 'smart' ? 'block' : 'none';
  $('manual-trim-controls').style.display = state.trimMode === 'manual' ? 'block' : 'none';

  $('smart-plan-note').innerHTML = `<span><strong>${escapeHtml(state.editPlan.strategy)}</strong> — Output: <strong>${effDur.toFixed(1)}s</strong></span>`;
  $('kept-segments-list').innerHTML = state.editPlan.segments
    .map((s, i) => `<span class="stat-tag ok">Keep ${i + 1}: ${s.start.toFixed(1)}–${s.end.toFixed(1)}s</span>`)
    .concat(
      (state.editPlan.removedRanges || []).map((r) => `<span class="stat-tag warn">Cut: ${r.start.toFixed(1)}–${r.end.toFixed(1)}s</span>`)
    )
    .join('');

  $('start-slider').value = String(state.manualStart);
  $('end-slider').value = String(state.manualEnd);
  $('start-val').textContent = `${state.manualStart.toFixed(1)}s`;
  $('end-val').textContent = `${state.manualEnd.toFixed(1)}s`;

  const srcShorter = srcDur > 0 && state.trimMode === 'smart' && srcDur < state.targetDuration - 0.25;
  $('shorter-source-wrap').style.display = srcShorter ? 'block' : 'none';
  $('stage-scrubber').max = String(Math.max(1, effDur).toFixed(1));
}

function redrawCurve() {
  const canvas = $('energy-canvas');
  const fallback = Array.from({ length: 48 }, (_, i) => 0.25 + 0.15 * Math.sin(i * 0.45));
  drawEnergyCurve(
    canvas,
    state.analysis?.curve || fallback,
    state.videoMeta.duration || 30,
    state.editPlan.segments,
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
    state.cropXNorm = result.cropXNorm ?? 0.5;
    $('crop-x-slider').value = String(Math.round(state.cropXNorm * 100));
    $('crop-x-val').textContent = `${Math.round(state.cropXNorm * 100)}%`;

    const note = $('analyze-note');
    note.style.display = 'flex';
    if (result.skippedReason) {
      note.className = 'notice-bar warn';
      note.innerHTML = `<span>${escapeHtml(result.skippedReason)}</span>`;
    } else {
      note.className = 'notice-bar ok';
      note.innerHTML = `<span>Found <strong>${result.moments.length}</strong> highlight window${result.moments.length === 1 ? '' : 's'} and <strong>${result.deadBins.length}s</strong> of low-energy pause candidates.</span>`;
    }

    const subjRow = $('subject-detected-row');
    subjRow.style.display = 'flex';
    subjRow.innerHTML = `
      <span class="stat-tag ok">Subject X: ${Math.round(state.cropXNorm * 100)}%</span>
      <span class="stat-tag">${result.hasAudio ? 'Audio + Motion scored' : 'Motion-only scored'}</span>
    `;

    recomputeEditPlan();
    if (result.moments.length > 0) {
      state.selectedMomentId = result.moments[0].id;
    }
    renderMomentsList();
    applyStageStyle();
    showToast('Highlights & subject position analysed');
  } catch (err) {
    showToast(`Analysis error: ${err.message}`);
  } finally {
    btn.disabled = false;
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
      if (!m) return;
      state.selectedMomentId = m.id;
      state.trimMode = 'manual';
      document.querySelectorAll('.trim-mode-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === 'manual'));
      state.manualStart = Number(m.start.toFixed(1));
      state.manualEnd = Number(Math.min(state.videoMeta.duration, m.end).toFixed(1));
      recomputeEditPlan();
      renderMomentsList();
      showToast(`Selected ${fmtSec(m.start)}–${fmtSec(m.end)}`);
    });
  });
}

// Animated Hook Preview Banner
function refreshHookBannerPreview() {
  try {
    const canvas = renderHookCanvas({
      text: state.hookText,
      themeId: state.hookThemeId,
      outputWidth: 720
    });
    state.hookPreviewDataUrl = canvas.toDataURL('image/png');
    $('hook-mini-preview').src = state.hookPreviewDataUrl;
    $('stage-hook-img').src = state.hookPreviewDataUrl;
  } catch {
    state.hookPreviewDataUrl = '';
  }
  renderHookThemeCards();
  updateStageOverlays(mapSourceTimeToOut($('stage-video').currentTime || 0));
}

function renderHookThemeCards() {
  const grid = $('hook-theme-grid');
  grid.innerHTML = HOOK_THEME_LIST.map((t) => `
    <button type="button" class="theme-card ${state.hookThemeId === t.id ? 'selected' : ''}" data-htheme="${t.id}">
      <div class="theme-card-bar" style="background:${t.accentBar};"></div>
      <strong>${escapeHtml(t.name)}</strong>
    </button>
  `).join('');

  grid.querySelectorAll('.theme-card').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.hookThemeId = btn.dataset.htheme;
      refreshHookBannerPreview();
      updateExportSummary();
    });
  });
}

// Speech-safe Captions
async function runTranscription() {
  if (!state.file) return;
  const btn = $('transcribe-btn');
  const note = $('whisper-note');
  btn.disabled = true;
  note.style.display = 'none';
  $('whisper-progress-wrap').style.display = 'flex';

  const firstSeg = state.editPlan.segments[0] || { start: 0, end: getEffectiveOutputDuration() };
  const clipDur = Math.max(1, getEffectiveOutputDuration());
  const updateP = (txt, pct) => {
    $('whisper-status-text').textContent = txt;
    $('whisper-progress-fill').style.width = `${Math.round(pct * 100)}%`;
    $('whisper-pct-text').textContent = `${Math.round(pct * 100)}%`;
  };

  try {
    updateP('Extracting 16 kHz mono audio...', 0.04);
    let audio16k;
    try {
      audio16k = await extractClipAudioFromFile(state.file, firstSeg.start, Math.min(state.videoMeta.duration, firstSeg.start + clipDur));
    } catch {
      updateP('Using FFmpeg audio fallback...', 0.06);
      const wavBlob = await extractWavSliceWithFFmpeg(state.file, firstSeg.start, clipDur, { onLog: appendLog });
      audio16k = await blobToFloat32Audio16k(wavBlob);
    }

    const res = await transcribeAudio16k(audio16k, { clipDuration: clipDur, onProgress: updateP });

    if (res.cues.length === 0) {
      note.style.display = 'flex';
      note.className = 'notice-bar warn';
      note.innerHTML = `<span>${escapeHtml(res.noSpeechReason || 'No clear English speech detected — no dialogue invented.')} Tap <strong>Action Callouts</strong> if you want non-dialogue sports cues.</span>`;
      showToast('No speech detected');
      return;
    }

    state.cues = res.cues;
    note.style.display = 'flex';
    note.className = 'notice-bar ok';
    note.innerHTML = `<span>Detected <strong>${res.cues.length}</strong> real speech caption line${res.cues.length === 1 ? '' : 's'} locally via Whisper.</span>`;
    renderCueList();
    refreshMetadataUI();
    showToast(`Generated ${res.cues.length} speech lines`);
  } catch (err) {
    note.style.display = 'flex';
    note.className = 'notice-bar error';
    note.innerHTML = `<span>${escapeHtml(err?.message || String(err))}</span>`;
  } finally {
    btn.disabled = false;
  }
}

function addContextualActionCues() {
  const cues = buildContextualActionCues(state.analysis?.curve || [], state.editPlan.segments, state.styleId);
  state.cues = cues;
  const note = $('whisper-note');
  note.style.display = 'flex';
  note.className = 'notice-bar ok';
  note.innerHTML = `<span>Added <strong>${cues.length}</strong> short contextual <strong>action callouts</strong> synced to peak moments (not dialogue). Edit or delete any line below.</span>`;
  renderCueList();
  showToast('Action callouts added');
}

function renderCueList() {
  const list = $('cue-list');
  $('cue-count-text').textContent = `${state.cues.length} caption line${state.cues.length === 1 ? '' : 's'}`;
  $('download-srt-btn').style.display = state.cues.length ? 'inline-flex' : 'none';

  if (!state.cues.length) {
    list.innerHTML = '<div class="section-meta" style="text-align:center; padding: 10px 0;">No captions yet. Tap <strong>Detect Speech (Whisper)</strong> for dialogue, or <strong>Action Callouts</strong> for non-speech action clips.</div>';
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
      if (state.cues[i]) state.cues[i].text = e.target.value;
    });
  });

  list.querySelectorAll('.cue-del').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      state.cues.splice(Number(e.target.dataset.delIdx), 1);
      renderCueList();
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
      state.musicVolume = Math.min(0.4, st.musicDefaultVol);
      $('music-vol').value = String(Math.round(state.musicVolume * 100));
      $('music-vol-val').textContent = `${Math.round(state.musicVolume * 100)}%`;
      $('builtin-music-label').textContent = `${st.name} CC0 score (${st.musicMood})`;
      applyStageStyle();
      refreshMetadataUI();
      updateExportSummary();
    });
  });
}

// Live Preview Stage (with exact cropXNorm, animated hook transform, & word-highlighted captions!)
function applyStageStyle() {
  const style = getStyle(state.styleId);
  const vid = $('stage-video');
  const bg = $('stage-bg-video');

  vid.style.filter = style.cssFilter;
  vid.classList.toggle('fit-blur', state.framing === 'blur');
  bg.classList.toggle('visible', state.framing === 'blur');
  const safeX = state.framing === 'crop' ? 50 : Math.round(state.cropXNorm * 100);
  vid.style.objectPosition = `${safeX}% center`;

  $('stage-vignette').style.opacity = String(style.vignetteOpacity);
  $('stage-hook-img-wrap').classList.toggle('pos-center', state.hookPosition === 'center');

  // Safe caption vertical placement mirrors ASS MarginV ratio
  const bottomPct = Math.round(captionMarginVRatio(state.captionPosition) * 100);
  $('stage-captions').style.bottom = `${bottomPct}%`;

  $('builtin-music-label').textContent = `${style.name} CC0 score (${style.musicMood})`;
  renderStyleCards();
  updateStageOverlays(mapSourceTimeToOut(vid.currentTime || 0));
}

function updateStageOverlays(outSec) {
  const outDur = Math.max(0.5, getEffectiveOutputDuration());
  const style = getStyle(state.styleId);
  $('stage-timecode').textContent = `${fmtSec(outSec)} / ${fmtSec(outDur)}`;

  // Animated hook transform mirrors FFmpeg overlay/scale/fade math
  const hookWrap = $('stage-hook-img-wrap');
  if (state.showHook && state.hookText.trim() && state.hookPreviewDataUrl) {
    const anim = computeHookAnimState(outSec, state.hookDuration, 460);
    hookWrap.style.opacity = String(anim.opacity.toFixed(3));
    hookWrap.style.transform = `translate(${anim.offsetX.toFixed(1)}px, ${anim.offsetY.toFixed(1)}px) scale(${anim.scale.toFixed(3)})`;
  } else {
    hookWrap.style.opacity = '0';
  }

  // Live synced word-highlighted caption preview
  const capEl = $('stage-captions');
  if (!state.showCaptions || !state.cues.length) {
    capEl.innerHTML = '';
    return;
  }
  const chunked = chunkCuesForStyle(state.cues, style.wordsPerCue);
  const active = chunked.find((c) => outSec >= c.start && outSec <= c.end);
  if (!active) {
    capEl.innerHTML = '';
    return;
  }

  const display = style.captionUpper ? active.text.toUpperCase() : active.text;
  if (style.id === 'documentary') {
    capEl.innerHTML = `<span class="cap-pill" style="background:rgba(16,18,22,0.84); color:#f3f1ec;">${escapeHtml(display)}</span>`;
    return;
  }
  const words = display.split(/\s+/).filter(Boolean);
  if (!state.wordHighlight || words.length === 1) {
    capEl.innerHTML = escapeHtml(display);
    return;
  }
  const frac = Math.max(0, Math.min(0.999, (outSec - active.start) / Math.max(0.1, active.end - active.start)));
  const activeIdx = Math.floor(frac * words.length);
  capEl.innerHTML = words
    .map((w, i) => (i === activeIdx ? `<span style="color:${style.accentHex}; display:inline-block; transform:scale(1.06);">${escapeHtml(w)}</span>` : escapeHtml(w)))
    .join(' ');
}

function updatePreviewBadges() {
  const style = getStyle(state.styleId);
  const effDur = getEffectiveOutputDuration();
  const cropLabel = state.framing === 'blur' ? 'Blur Fill' : state.framing === 'smart' ? `Smart Crop (${Math.round(state.cropXNorm * 100)}%)` : 'Center Crop';
  $('preview-badges').innerHTML = `
    <span class="stat-tag ok">${effDur.toFixed(1)}s</span>
    <span class="stat-tag">${style.name}</span>
    <span class="stat-tag">${cropLabel}</span>
    <span class="stat-tag">${state.showHook ? `Hook: ${getHookTheme(state.hookThemeId).name}` : 'Hook off'}</span>
  `;
}

function pauseStage() {
  $('stage-video').pause();
  $('stage-bg-video').pause();
  $('stage-frame').classList.remove('playing');
  $('play-icon-svg').innerHTML = '<polygon points="6 4 20 12 6 20 6 4"/>';
  if (state.animRaf) {
    cancelAnimationFrame(state.animRaf);
    state.animRaf = null;
  }
  if (state.previewAudio) state.previewAudio.pause();
}

function startAnimLoop() {
  if (state.animRaf) cancelAnimationFrame(state.animRaf);
  const tick = () => {
    const vid = $('stage-video');
    if (vid.paused) return;

    // Seamless skip across removed dead-time pauses during preview!
    const abs = vid.currentTime;
    const activeSegIdx = state.editPlan.segments.findIndex((s) => abs >= s.start - 0.05 && abs <= s.end + 0.02);
    if (activeSegIdx === -1) {
      const nextSeg = state.editPlan.segments.find((s) => s.start > abs);
      const jumpTo = nextSeg ? nextSeg.start : state.editPlan.segments[0]?.start || 0;
      vid.currentTime = jumpTo;
      $('stage-bg-video').currentTime = jumpTo;
    }

    const outSec = mapSourceTimeToOut(vid.currentTime);
    $('stage-scrubber').value = outSec.toFixed(1);
    $('stage-pos-label').textContent = `${outSec.toFixed(1)}s`;
    updateStageOverlays(outSec);
    state.animRaf = requestAnimationFrame(tick);
  };
  state.animRaf = requestAnimationFrame(tick);
}

function toggleStagePlay() {
  const vid = $('stage-video');
  const bg = $('stage-bg-video');
  if (vid.paused) {
    const outDur = getEffectiveOutputDuration();
    const curOut = mapSourceTimeToOut(vid.currentTime);
    if (curOut >= outDur - 0.2) {
      const startAbs = state.editPlan.segments[0]?.start || 0;
      vid.currentTime = startAbs;
      bg.currentTime = startAbs;
    }
    vid.volume = Math.max(0, Math.min(1, state.originalVolume));
    vid.play().catch(() => {});
    if (state.framing === 'blur') bg.play().catch(() => {});
    $('stage-frame').classList.add('playing');
    $('play-icon-svg').innerHTML = '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
    startAnimLoop();
  } else {
    pauseStage();
  }
}

function seekStageTo(outSec) {
  const mapped = mapOutTimeToSource(outSec);
  $('stage-video').currentTime = mapped.abs;
  $('stage-bg-video').currentTime = mapped.abs;
  $('stage-scrubber').value = outSec.toFixed(1);
  $('stage-pos-label').textContent = `${outSec.toFixed(1)}s`;
  updateStageOverlays(outSec);
}

// Audio Previews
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
    const blob = await generateBuiltInMusic(getStyle(state.styleId).musicMood, 10);
    state.previewAudio = new Audio(URL.createObjectURL(blob));
    state.previewAudio.volume = Math.min(1, Math.max(0.15, state.musicVolume * 1.8));
    state.previewAudio.addEventListener('ended', () => { btn.textContent = 'Preview Beat'; });
    await state.previewAudio.play();
    btn.textContent = 'Stop Preview';
  } catch {
    showToast('Could not preview music');
    btn.textContent = 'Preview Beat';
  } finally {
    btn.disabled = false;
  }
}

async function previewHookSfx() {
  try {
    const blob = await generateHookSfxPreview();
    const audio = new Audio(URL.createObjectURL(blob));
    audio.volume = Math.min(1, Math.max(0.2, state.sfxVolume));
    await audio.play();
  } catch {
    showToast('Could not preview SFX');
  }
}

// Pre-export Summary Grid & Metadata
function updateExportSummary() {
  const style = getStyle(state.styleId);
  const srcDur = state.videoMeta.duration || 0;
  const effDur = getEffectiveOutputDuration();
  const cropLabel = state.framing === 'blur'
    ? 'Blur Fill'
    : state.framing === 'smart'
      ? `Smart (${Math.round(state.cropXNorm * 100)}%)`
      : 'Center Crop';
  const hookStatus = state.showHook && state.hookText.trim()
    ? `${getHookTheme(state.hookThemeId).name} · ${state.hookDuration.toFixed(1)}s`
    : 'Disabled';
  const capStatus = state.showCaptions && state.cues.length
    ? `${state.cues.length} lines (${state.captionPosition})`
    : 'Disabled';
  const musicLabel = state.musicMode === 'none'
    ? 'Off'
    : state.musicMode === 'builtin'
      ? `${Math.round(state.musicVolume * 100)}% CC0`
      : (state.customMusicFile ? `${Math.round(state.musicVolume * 100)}% Custom` : 'Off');
  const sfxLabel = (state.hookSfx || state.highlightSfx) ? `${Math.round(state.sfxVolume * 100)}% On` : 'Off';

  const cells = [
    { k: 'Original Duration', v: srcDur ? `${srcDur.toFixed(1)}s` : '—' },
    { k: 'Final Target Duration', v: `${effDur.toFixed(1)}s (${state.editPlan.segments.length} seg)` },
    { k: 'Editing Style', v: style.name },
    { k: 'Crop Mode', v: cropLabel },
    { k: 'Opening Hook', v: hookStatus },
    { k: 'Captions', v: capStatus },
    { k: 'Audio Mix', v: `Orig ${Math.round(state.originalVolume * 100)}% · Mus ${musicLabel} · FX ${sfxLabel}` },
    { k: 'Export Resolution', v: state.resolution === '1080' ? '1080×1920 MP4' : '720×1280 MP4' }
  ];

  $('export-spec-grid').innerHTML = cells
    .map((c) => `<div class="spec-cell"><div class="k">${c.k}</div><div class="v">${escapeHtml(c.v)}</div></div>`)
    .join('');
}

function refreshMetadataUI() {
  const effDur = getEffectiveOutputDuration();
  const meta = generateYouTubeMetadata({
    cues: state.cues,
    styleId: state.styleId,
    hookText: state.hookText.replace(/\n/g, ' '),
    filename: state.file?.name || '',
    duration: effDur,
    startSec: state.editPlan.segments[0]?.start || 0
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

  const effDur = getEffectiveOutputDuration();
  const style = getStyle(state.styleId);
  const outWidth = state.resolution === '720' ? 720 : 1080;

  try {
    let hookPngBytes = null;
    if (state.showHook && state.hookText.trim()) {
      $('render-status-text').textContent = 'Rendering animated hook graphic...';
      const hookRendered = await renderHookPngBytes({
        text: state.hookText,
        themeId: state.hookThemeId,
        outputWidth: outWidth
      });
      hookPngBytes = hookRendered.bytes;
    }

    let musicBlob = null;
    if (state.musicMode === 'builtin' && state.musicVolume > 0.005) {
      $('render-status-text').textContent = 'Synthesizing CC0 background music...';
      musicBlob = await generateBuiltInMusic(style.musicMood, Math.ceil(effDur + 1));
    } else if (state.musicMode === 'custom' && state.customMusicFile && state.musicVolume > 0.005) {
      musicBlob = state.customMusicFile;
    }

    let sfxBlob = null;
    if ((state.hookSfx || state.highlightSfx) && state.sfxVolume > 0.005) {
      $('render-status-text').textContent = 'Synthesizing hook & highlight SFX...';
      const hitTimes = state.highlightSfx
        ? getHighlightPeakTimesInOutput(state.analysis?.curve || [], state.editPlan.segments, 2)
        : [];
      sfxBlob = await generateSfxTrack({
        durationSec: effDur,
        hookSfx: state.hookSfx && state.showHook,
        highlightTimes: hitTimes
      });
    }

    const result = await renderShortWithFFmpeg({
      file: state.file,
      segments: state.editPlan.segments,
      targetDuration: state.targetDuration,
      allowSlowExtend: state.allowSlowExtend,
      styleId: state.styleId,
      framing: state.framing,
      cropXNorm: state.cropXNorm,
      resolution: state.resolution,
      cues: state.cues,
      showCaptions: state.showCaptions,
      captionPosition: state.captionPosition,
      wordHighlight: state.wordHighlight,
      showHook: state.showHook,
      hookPngBytes,
      hookPosition: state.hookPosition,
      hookDuration: state.hookDuration,
      hasSourceAudio: state.videoMeta.hasAudio,
      originalVolume: state.originalVolume,
      musicBlob,
      musicVolume: state.musicVolume,
      duckMusic: state.duckMusic,
      sfxBlob,
      sfxVolume: state.sfxVolume,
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
          const rem = Math.max(1, Math.round(elapsed / pct - elapsed));
          $('render-eta-text').textContent = `Elapsed ${Math.round(elapsed)}s · ~${rem}s remaining`;
        }
      },
      onLog: appendLog
    });

    if (state.outputUrl) URL.revokeObjectURL(state.outputUrl);
    state.outputBlob = result.blob;
    state.outputUrl = URL.createObjectURL(result.blob);
    state.lastCommand = result.command;

    const outName = `shorts-${state.styleId}-${Math.round(result.durationSec)}s-${result.height}p.mp4`;
    $('output-video').src = state.outputUrl;
    $('download-mp4-btn').href = state.outputUrl;
    $('download-mp4-btn').download = outName;
    $('output-meta-badge').textContent = `${result.width}×${result.height} · ${result.durationSec.toFixed(1)}s · ${fmtBytes(result.sizeBytes)}`;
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
    $('next-btn').textContent = state.outputBlob ? 'Render Again' : 'Render Final MP4';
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

// 30s Action Demo MP4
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
    state.targetDuration = 28;
    $('custom-dur-input').value = '28';
    await runHighlightAnalysis();
    // Seed clear action callouts synced to demo peaks (never pretending to be speech!)
    state.cues = [
      { start: 3.4, end: 6.2, text: 'ROUND ONE BEGINS', kind: 'action' },
      { start: 9.0, end: 12.2, text: 'WHOA LOOK AT THAT', kind: 'action' },
      { start: 18.2, end: 21.8, text: 'ROBOT TAKES THE LEAD', kind: 'action' },
      { start: 23.0, end: 27.2, text: 'CLUTCH FINAL FINISH', kind: 'action' }
    ];
    renderCueList();
    goToStep(2);
  } catch (err) {
    showToast(`Demo failed: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
}

// Event Bindings
function bindEvents() {
  $('video-input').addEventListener('change', (e) => loadVideoFile(e.target.files?.[0]));
  $('clear-video-btn').addEventListener('click', clearVideo);
  $('demo-clip-btn').addEventListener('click', handleDemoClip);

  const dz = $('dropzone');
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    if (e.dataTransfer?.files?.[0]) loadVideoFile(e.dataTransfer.files[0]);
  });

  // 8-step nav
  document.querySelectorAll('.step-tab').forEach((tab) => {
    tab.addEventListener('click', () => goToStep(Number(tab.dataset.step)));
  });
  $('back-btn').addEventListener('click', () => goToStep(state.step - 1));
  $('next-btn').addEventListener('click', () => {
    if (state.step < 8) goToStep(state.step + 1);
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

  // Step 2: Analyze
  $('analyze-btn').addEventListener('click', runHighlightAnalysis);
  $('energy-canvas').addEventListener('click', (e) => {
    if (!state.videoMeta.duration) return;
    const rect = e.target.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const targetAbs = ratio * state.videoMeta.duration;
    const len = Math.min(state.videoMeta.duration, state.targetDuration);
    state.trimMode = 'manual';
    document.querySelectorAll('.trim-mode-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === 'manual'));
    state.manualStart = Number(Math.max(0, Math.min(state.videoMeta.duration - len, targetAbs - len / 2)).toFixed(1));
    state.manualEnd = Number(Math.min(state.videoMeta.duration, state.manualStart + len).toFixed(1));
    recomputeEditPlan();
  });

  // Step 3: Duration & Timing
  document.querySelectorAll('.dur-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.dur-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const d = Number(btn.dataset.dur);
      state.targetDuration = d;
      $('custom-dur-input').value = String(d);
      if (state.trimMode === 'manual') {
        state.manualEnd = Number(Math.min(state.videoMeta.duration, state.manualStart + d).toFixed(1));
      }
      recomputeEditPlan();
    });
  });

  $('apply-dur-btn').addEventListener('click', () => {
    const val = Math.max(5, Math.min(60, Number($('custom-dur-input').value) || 28));
    state.targetDuration = val;
    $('custom-dur-input').value = String(val);
    document.querySelectorAll('.dur-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.dur) === val));
    if (state.trimMode === 'manual') {
      state.manualEnd = Number(Math.min(state.videoMeta.duration, state.manualStart + val).toFixed(1));
    }
    recomputeEditPlan();
    showToast(`Target duration set to ${val}s`);
  });

  document.querySelectorAll('.trim-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.trim-mode-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.trimMode = btn.dataset.mode;
      recomputeEditPlan();
    });
  });

  $('start-slider').addEventListener('input', (e) => {
    state.manualStart = Math.min(Number(e.target.value), state.manualEnd - 1);
    state.targetDuration = Number((state.manualEnd - state.manualStart).toFixed(1));
    $('custom-dur-input').value = String(state.targetDuration);
    recomputeEditPlan();
  });
  $('end-slider').addEventListener('input', (e) => {
    state.manualEnd = Math.max(Number(e.target.value), state.manualStart + 1);
    state.targetDuration = Number((state.manualEnd - state.manualStart).toFixed(1));
    $('custom-dur-input').value = String(state.targetDuration);
    recomputeEditPlan();
  });
  $('toggle-slow-extend').addEventListener('change', (e) => {
    state.allowSlowExtend = e.target.checked;
    refreshDurationUI();
    updateExportSummary();
  });

  // Step 4: Crop
  document.querySelectorAll('.frame-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.frame-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.framing = btn.dataset.frame;
      $('subject-crop-controls').style.display = state.framing === 'smart' ? 'block' : 'none';
      applyStageStyle();
      updateExportSummary();
    });
  });
  $('crop-x-slider').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    state.cropXNorm = v / 100;
    $('crop-x-val').textContent = `${v}%`;
    applyStageStyle();
  });
  $('auto-subject-btn').addEventListener('click', () => {
    state.cropXNorm = state.analysis?.cropXNorm ?? 0.5;
    $('crop-x-slider').value = String(Math.round(state.cropXNorm * 100));
    $('crop-x-val').textContent = `${Math.round(state.cropXNorm * 100)}%`;
    applyStageStyle();
    showToast('Applied detected subject position');
  });
  $('center-subject-btn').addEventListener('click', () => {
    state.cropXNorm = 0.5;
    $('crop-x-slider').value = '50';
    $('crop-x-val').textContent = '50%';
    applyStageStyle();
  });

  // Step 5: Hook & Captions
  $('hook-input').value = state.hookText;
  $('hook-input').addEventListener('input', (e) => {
    state.hookText = e.target.value;
    refreshHookBannerPreview();
  });
  $('toggle-hook').addEventListener('change', (e) => {
    state.showHook = e.target.checked;
    $('hook-config-wrap').style.display = state.showHook ? 'block' : 'none';
    updateStageOverlays(mapSourceTimeToOut($('stage-video').currentTime || 0));
    updateExportSummary();
  });
  $('auto-hook-btn').addEventListener('click', () => {
    const activeMoment = state.analysis?.moments?.find((m) => m.id === state.selectedMomentId) || null;
    state.hookText = generateHookFromTranscript(state.cues, state.styleId, activeMoment);
    $('hook-input').value = state.hookText;
    refreshHookBannerPreview();
    showToast('Hook updated');
  });
  document.querySelectorAll('.hook-pos-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.hook-pos-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.hookPosition = btn.dataset.hpos;
      applyStageStyle();
    });
  });
  $('hook-dur-slider').addEventListener('input', (e) => {
    state.hookDuration = Number(e.target.value);
    $('hook-dur-val').textContent = `${state.hookDuration.toFixed(1)}s`;
    updateExportSummary();
  });

  $('toggle-captions').addEventListener('change', (e) => { state.showCaptions = e.target.checked; updateExportSummary(); });
  $('toggle-word-hl').addEventListener('change', (e) => { state.wordHighlight = e.target.checked; });
  document.querySelectorAll('.cap-pos-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.cap-pos-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.captionPosition = btn.dataset.cpos;
      applyStageStyle();
      updateExportSummary();
    });
  });
  $('transcribe-btn').addEventListener('click', runTranscription);
  $('action-cues-btn').addEventListener('click', addContextualActionCues);
  $('add-cue-btn').addEventListener('click', () => {
    const outDur = getEffectiveOutputDuration();
    const lastEnd = state.cues.length ? state.cues[state.cues.length - 1].end : 3.0;
    const s = Math.min(Math.max(0, outDur - 1), lastEnd);
    state.cues.push({ start: Number(s.toFixed(1)), end: Number(Math.min(outDur, s + 2.5).toFixed(1)), text: 'New caption line', kind: 'manual' });
    renderCueList();
  });
  $('download-srt-btn').addEventListener('click', () => {
    const srt = buildSrt(state.cues, getEffectiveOutputDuration());
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([srt], { type: 'text/plain;charset=utf-8' }));
    a.download = 'shorts-captions.srt';
    a.click();
    showToast('SRT captions saved');
  });

  // Step 6: 3-Bus Audio
  $('orig-vol').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    state.originalVolume = v / 100;
    $('orig-vol-val').textContent = `${v}%`;
    updateExportSummary();
  });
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
    updateExportSummary();
  });
  $('toggle-duck').addEventListener('change', (e) => { state.duckMusic = e.target.checked; });
  $('toggle-hook-sfx').addEventListener('change', (e) => { state.hookSfx = e.target.checked; updateExportSummary(); });
  $('toggle-highlight-sfx').addEventListener('change', (e) => { state.highlightSfx = e.target.checked; updateExportSummary(); });
  $('sfx-vol').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    state.sfxVolume = v / 100;
    $('sfx-vol-val').textContent = `${v}%`;
    updateExportSummary();
  });
  $('preview-sfx-btn').addEventListener('click', previewHookSfx);

  // Step 7: Preview stage
  $('stage-play-overlay').addEventListener('click', toggleStagePlay);
  $('stage-play-btn').addEventListener('click', toggleStagePlay);
  $('stage-scrubber').addEventListener('input', (e) => seekStageTo(Number(e.target.value)));

  // Step 8: Export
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
  $('copy-cmd-btn').addEventListener('click', () => copyText(state.lastCommand || 'Render once to view command', 'FFmpeg command copied'));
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
renderHookThemeCards();
refreshHookBannerPreview();
applyStageStyle();
initDiagnostics();
bindEvents();
