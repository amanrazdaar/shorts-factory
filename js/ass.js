// ASS (Advanced SubStation Alpha) & SRT generator for libass inside FFmpeg.wasm
// Supports word-by-word active highlighting, YouTube Shorts safe margins,
// and configurable caption vertical placement to avoid covering faces/subjects.
// Note: Animated opening hooks are rendered separately via Canvas 2D PNG overlay
// (js/hook.js) for full-color emoji support, glow, gradients, and motion graphics.

import { getStyle } from './styles.js';

function pad(n, width = 2) {
  return String(Math.floor(n)).padStart(width, '0');
}

export function formatAssTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = Math.floor(s % 60);
  const cs = Math.min(99, Math.round((s - Math.floor(s)) * 100));
  return `${h}:${pad(m)}:${pad(rem)}.${pad(cs)}`;
}

export function formatSrtTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = Math.floor(s % 60);
  const ms = Math.min(999, Math.round((s - Math.floor(s)) * 1000));
  return `${pad(h)}:${pad(m)}:${pad(rem)},${pad(ms, 3)}`;
}

function escapeAssText(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\r?\n/g, '\\N')
    .trim();
}

/**
 * Splits long Whisper segments into short, punchy Shorts cues.
 */
export function chunkCuesForStyle(cues, wordsPerCue = 3) {
  const out = [];
  for (const cue of cues) {
    const text = String(cue.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const words = text.split(' ');
    const duration = Math.max(0.45, (cue.end || cue.start + 1.5) - cue.start);

    if (words.length <= wordsPerCue + 1) {
      out.push({ start: cue.start, end: cue.start + duration, text, kind: cue.kind || 'speech' });
      continue;
    }

    const totalChunks = Math.ceil(words.length / wordsPerCue);
    const chunkDur = duration / totalChunks;
    for (let i = 0; i < totalChunks; i++) {
      const slice = words.slice(i * wordsPerCue, (i + 1) * wordsPerCue).join(' ');
      out.push({
        start: cue.start + i * chunkDur,
        end: cue.start + (i + 1) * chunkDur,
        text: slice,
        kind: cue.kind || 'speech'
      });
    }
  }
  return out;
}

/**
 * Generates word-by-word active highlight events inside a single chunk so each
 * spoken word pops in the style's highlight color cleanly in libass.
 */
function buildWordHighlightDialogues(cue, style, clipDuration) {
  const display = style.captionUpper ? cue.text.toUpperCase() : cue.text;
  const escaped = escapeAssText(display);
  const words = escaped.split(/\s+/).filter(Boolean);
  const start = Math.max(0, cue.start);
  const end = Math.min(clipDuration, Math.max(start + 0.35, cue.end));

  if (words.length === 0) return [];
  if (style.id === 'documentary' || words.length === 1) {
    return [
      `Dialogue: 1,${formatAssTime(start)},${formatAssTime(end)},Caption,,0,0,0,,{\\fad(60,80)}${escaped}`
    ];
  }

  const events = [];
  const wordDur = (end - start) / words.length;
  for (let i = 0; i < words.length; i++) {
    const ws = start + i * wordDur;
    const we = i === words.length - 1 ? end : start + (i + 1) * wordDur;
    const line = words
      .map((w, idx) =>
        idx === i
          ? `{\\c${style.captionHighlight}&\\fscx108\\fscy108}${w}{\\c${style.captionPrimary}&\\fscx100\\fscy100}`
          : w
      )
      .join(' ');
    const fad = i === 0 ? '\\fad(50,0)' : i === words.length - 1 ? '\\fad(0,70)' : '';
    events.push(
      `Dialogue: 1,${formatAssTime(ws)},${formatAssTime(we)},Caption,,0,0,0,,{${fad}}${line}`
    );
  }
  return events;
}

/**
 * Computes safe ASS MarginV based on caption position choice.
 * Always keeps captions clear of the YouTube Shorts bottom interaction zone.
 */
export function captionMarginVRatio(position = 'safe-low') {
  if (position === 'mid-low') return 0.34;
  if (position === 'upper-mid') return 0.56;
  return 0.22; // safe-low (default, above YouTube Shorts title/subscribe bar)
}

export function buildAssSubtitles({
  cues = [],
  styleId = 'viral',
  clipDuration = 28,
  width = 1080,
  height = 1920,
  showCaptions = true,
  captionPosition = 'safe-low',
  wordHighlight = true
}) {
  const style = getStyle(styleId);
  const scale = width / 1080;
  const capSize = Math.round(style.captionFontSize * scale);
  const outline = Math.max(2, Math.round(style.captionOutlinePx * scale));
  const capMarginV = Math.round(height * captionMarginVRatio(captionPosition));
  const marginLR = Math.round(width * 0.08);
  const marginR = Math.round(width * 0.13); // Keep clear of YouTube Shorts right button rail

  const lines = [
    '[Script Info]',
    'Title: Shorts Factory Export',
    'ScriptType: v4.00+',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Caption,DejaVu Sans,${capSize},${style.captionPrimary},${style.captionHighlight},${style.captionOutline},${style.captionBack},-1,0,0,0,100,100,0.6,0,${style.captionBorderStyle},${outline},${style.captionBorderStyle === 3 ? 0 : 2},2,${marginLR},${marginR},${capMarginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];

  if (showCaptions && cues.length > 0) {
    const chunked = chunkCuesForStyle(cues, style.wordsPerCue);
    for (const cue of chunked) {
      if (cue.end <= 0 || cue.start >= clipDuration) continue;
      if (wordHighlight) {
        lines.push(...buildWordHighlightDialogues(cue, style, clipDuration));
      } else {
        const display = style.captionUpper ? cue.text.toUpperCase() : cue.text;
        const start = Math.max(0, cue.start);
        const end = Math.min(clipDuration, Math.max(start + 0.35, cue.end));
        lines.push(
          `Dialogue: 1,${formatAssTime(start)},${formatAssTime(end)},Caption,,0,0,0,,{\\fad(60,80)}${escapeAssText(display)}`
        );
      }
    }
  }

  return lines.join('\n') + '\n';
}

export function buildSrt(cues = [], clipDuration = 30) {
  return cues
    .filter((c) => c.text && c.text.trim() && c.start < clipDuration)
    .map((c, i) => {
      const s = Math.max(0, c.start);
      const e = Math.min(clipDuration, Math.max(s + 0.3, c.end));
      return `${i + 1}\n${formatSrtTime(s)} --> ${formatSrtTime(e)}\n${c.text.trim()}\n`;
    })
    .join('\n');
}
