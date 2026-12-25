// ASS (Advanced SubStation Alpha) & SRT generator for libass inside FFmpeg.wasm
// Uses bundled DejaVu Sans (Bold) for deterministic offline rendering inside Android Chrome.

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
    const duration = Math.max(0.4, (cue.end || cue.start + 1.5) - cue.start);

    if (words.length <= wordsPerCue + 1) {
      out.push({ start: cue.start, end: cue.start + duration, text });
      continue;
    }

    const totalChunks = Math.ceil(words.length / wordsPerCue);
    const chunkDur = duration / totalChunks;
    for (let i = 0; i < totalChunks; i++) {
      const slice = words.slice(i * wordsPerCue, (i + 1) * wordsPerCue).join(' ');
      out.push({
        start: cue.start + i * chunkDur,
        end: cue.start + (i + 1) * chunkDur,
        text: slice
      });
    }
  }
  return out;
}

/**
 * Builds karaoke-like highlight text for the first key word/last word when style prefers punch.
 */
function styleLineWithAccent(rawText, style) {
  const display = style.captionUpper ? rawText.toUpperCase() : rawText;
  const escaped = escapeAssText(display);
  const parts = escaped.split(' ');
  if (style.id === 'documentary' || parts.length < 2) {
    return escaped;
  }
  // Highlight the strongest word (longest word or last word) in the accent color
  let idx = parts.length - 1;
  let maxLen = 0;
  for (let i = 0; i < parts.length; i++) {
    const clean = parts[i].replace(/[^A-Za-z0-9]/g, '');
    if (clean.length > maxLen) {
      maxLen = clean.length;
      idx = i;
    }
  }
  parts[idx] = `{\\c${style.captionHighlight}&}${parts[idx]}{\\c${style.captionPrimary}&}`;
  return parts.join(' ');
}

export function buildAssSubtitles({
  cues = [],
  styleId = 'viral',
  hookText = '',
  hookDuration = 3.2,
  clipDuration = 28,
  width = 1080,
  height = 1920,
  showCaptions = true,
  showHook = true
}) {
  const style = getStyle(styleId);
  const scale = width / 1080;
  const capSize = Math.round(style.captionFontSize * scale);
  const hookSize = Math.round(50 * scale);
  const outline = Math.max(2, Math.round(style.captionOutlinePx * scale));
  const hookPad = Math.max(8, Math.round(16 * scale));
  const capMarginV = Math.round(height * 0.22); // Keep clear of YouTube Shorts bottom chrome
  const hookMarginV = Math.round(height * 0.115);
  const marginLR = Math.round(width * 0.08);
  const marginR = Math.round(width * 0.13); // Keep clear of YouTube Shorts right action rail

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
    `Style: Caption,DejaVu Sans,${capSize},${style.captionPrimary},${style.captionHighlight},${style.captionOutline},${style.captionBack},-1,0,0,0,100,100,0.5,0,${style.captionBorderStyle},${outline},${style.captionBorderStyle === 3 ? 0 : 2},2,${marginLR},${marginR},${capMarginV},1`,
    `Style: Hook,DejaVu Sans,${hookSize},${style.hookTextColor},${style.hookTextColor},${style.hookColor},${style.hookColor},-1,0,0,0,100,100,1.2,0,3,${hookPad},0,8,${marginLR},${marginLR},${hookMarginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];

  if (showHook && hookText && hookText.trim()) {
    const cleanHook = escapeAssText(style.captionUpper ? hookText.toUpperCase() : hookText.trim());
    const endT = Math.min(clipDuration, Math.max(1.5, hookDuration));
    lines.push(
      `Dialogue: 2,${formatAssTime(0)},${formatAssTime(endT)},Hook,,0,0,0,,{\\fad(140,260)}${cleanHook}`
    );
  }

  if (showCaptions && cues.length > 0) {
    const chunked = chunkCuesForStyle(cues, style.wordsPerCue);
    for (const cue of chunked) {
      if (cue.end <= 0 || cue.start >= clipDuration) continue;
      const start = Math.max(0, cue.start);
      const end = Math.min(clipDuration, Math.max(start + 0.35, cue.end));
      const styled = styleLineWithAccent(cue.text, style);
      lines.push(
        `Dialogue: 1,${formatAssTime(start)},${formatAssTime(end)},Caption,,0,0,0,,{\\fad(60,90)}${styled}`
      );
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
