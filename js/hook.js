// Professional Animated Opening Hook Engine
// Renders crisp RGBA banner PNGs via Canvas 2D (native full-color emojis, semi-transparent
// dark gradient panels, glowing edges, multi-line auto-fitting, outline + glow + shadow).
// Same theme & easing math drives both the live Preview stage and FFmpeg.wasm export.

export const DEFAULT_HOOK_TEXT = 'HUMAN VS ROBOT 🤖\nWHO WILL WIN?';

export const HOOK_THEMES = {
  sports: {
    id: 'sports',
    name: 'Sports Energy',
    tagline: 'Amber/flame gradient, high-impact glow',
    gradStart: 'rgba(18, 13, 6, 0.90)',
    gradMid: 'rgba(34, 21, 5, 0.86)',
    gradEnd: 'rgba(14, 10, 6, 0.90)',
    borderTop: 'rgba(255, 196, 56, 0.92)',
    borderBottom: 'rgba(255, 90, 38, 0.85)',
    line1Fill: '#FFFFFF',
    line2Fill: '#FFB020',
    stroke: '#09090B',
    glow: 'rgba(255, 148, 28, 0.82)',
    accentBar: 'linear-gradient(90deg, #ff5a26, #ffb020, #ff5a26)',
    barSolidA: '#FF5A26',
    barSolidB: '#FFB020',
    uppercase: true
  },
  cinematic: {
    id: 'cinematic',
    name: 'Cinematic',
    tagline: 'Sleek dark glass gradient, cool silver-blue glow',
    gradStart: 'rgba(10, 14, 22, 0.88)',
    gradMid: 'rgba(20, 29, 44, 0.82)',
    gradEnd: 'rgba(10, 14, 22, 0.88)',
    borderTop: 'rgba(200, 222, 255, 0.72)',
    borderBottom: 'rgba(77, 163, 255, 0.68)',
    line1Fill: '#F5F7FA',
    line2Fill: '#9ED0FF',
    stroke: '#07090D',
    glow: 'rgba(77, 163, 255, 0.68)',
    accentBar: 'linear-gradient(90deg, #3272c4, #a8d4ff, #3272c4)',
    barSolidA: '#3272C4',
    barSolidB: '#A8D4FF',
    uppercase: false
  },
  viral: {
    id: 'viral',
    name: 'Viral Pop',
    tagline: 'Vermilion-dark panel, bold scroll-stopping pop',
    gradStart: 'rgba(28, 9, 6, 0.92)',
    gradMid: 'rgba(66, 18, 8, 0.88)',
    gradEnd: 'rgba(20, 8, 12, 0.92)',
    borderTop: 'rgba(255, 98, 48, 0.95)',
    borderBottom: 'rgba(255, 214, 92, 0.90)',
    line1Fill: '#FFFFFF',
    line2Fill: '#FFD45C',
    stroke: '#0B0708',
    glow: 'rgba(255, 88, 38, 0.88)',
    accentBar: 'linear-gradient(90deg, #ff3d2e, #ffd45c, #ff3d2e)',
    barSolidA: '#FF3D2E',
    barSolidB: '#FFD45C',
    uppercase: true
  }
};

export const HOOK_THEME_LIST = [HOOK_THEMES.sports, HOOK_THEMES.cinematic, HOOK_THEMES.viral];

export function getHookTheme(id) {
  return HOOK_THEMES[id] || HOOK_THEMES.sports;
}

function normalizeLines(text, theme) {
  const rawLines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3);
  if (!rawLines.length) return [];
  return rawLines.map((l) => (theme.uppercase ? l.toUpperCase() : l));
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

/**
 * Computes auto-fit font sizes so every line stays comfortably inside the banner panel.
 */
function fitLineFontSize(ctx, text, maxW, startSize, minSize, fontStack) {
  let size = startSize;
  while (size > minSize) {
    ctx.font = `900 ${size}px ${fontStack}`;
    if (ctx.measureText(text).width <= maxW) break;
    size -= 2;
  }
  return size;
}

/**
 * Renders the animated hook banner into an HTML5 canvas (high-res transparent RGBA).
 * Used both for crisp preview inspection and as the PNG overlay source inside FFmpeg.
 */
export function renderHookCanvas({
  text = DEFAULT_HOOK_TEXT,
  themeId = 'sports',
  outputWidth = 1080
} = {}) {
  const theme = getHookTheme(themeId);
  const lines = normalizeLines(text, theme);
  const scale = outputWidth / 1080;

  // Panel dimensions scaled to output width with extra padding margin for glow & shadows
  const padMargin = Math.round(34 * scale);
  const panelW = Math.round(920 * scale);
  const isMulti = lines.length >= 2;
  const panelH = Math.round((isMulti ? (lines.length === 3 ? 286 : 226) : 144) * scale);

  const canvas = document.createElement('canvas');
  canvas.width = panelW + padMargin * 2;
  canvas.height = panelH + padMargin * 2;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (!lines.length) return canvas;

  const px = padMargin;
  const py = padMargin;
  const radius = Math.round(28 * scale);

  // Outer ambient glow + deep shadow
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.72)';
  ctx.shadowBlur = Math.round(28 * scale);
  ctx.shadowOffsetY = Math.round(12 * scale);
  roundRectPath(ctx, px, py, panelW, panelH, radius);
  const grad = ctx.createLinearGradient(px, py, px + panelW, py + panelH);
  grad.addColorStop(0, theme.gradStart);
  grad.addColorStop(0.5, theme.gradMid);
  grad.addColorStop(1, theme.gradEnd);
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.restore();

  // Inner subtle highlight sheen across top half
  ctx.save();
  roundRectPath(ctx, px, py, panelW, panelH, radius);
  ctx.clip();
  const sheen = ctx.createLinearGradient(px, py, px, py + panelH * 0.55);
  sheen.addColorStop(0, 'rgba(255,255,255,0.14)');
  sheen.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = sheen;
  ctx.fillRect(px, py, panelW, panelH * 0.55);

  // Top & bottom glowing energy strips
  const barH = Math.max(4, Math.round(7 * scale));
  const barGrad = ctx.createLinearGradient(px, py, px + panelW, py);
  barGrad.addColorStop(0, theme.barSolidA);
  barGrad.addColorStop(0.5, theme.barSolidB);
  barGrad.addColorStop(1, theme.barSolidA);
  ctx.fillStyle = barGrad;
  ctx.fillRect(px, py, panelW, barH);
  ctx.globalAlpha = 0.8;
  ctx.fillRect(px, py + panelH - Math.max(3, Math.round(5 * scale)), panelW, Math.max(3, Math.round(5 * scale)));
  ctx.restore();

  // Crisp glowing border
  ctx.save();
  const borderGrad = ctx.createLinearGradient(px, py, px, py + panelH);
  borderGrad.addColorStop(0, theme.borderTop);
  borderGrad.addColorStop(1, theme.borderBottom);
  ctx.strokeStyle = borderGrad;
  ctx.lineWidth = Math.max(2, Math.round(3.5 * scale));
  ctx.shadowColor = theme.glow;
  ctx.shadowBlur = Math.round(14 * scale);
  roundRectPath(ctx, px, py, panelW, panelH, radius);
  ctx.stroke();
  ctx.restore();

  // Typography with auto-fit & native color emoji fallback
  const fontStack = `'Space Grotesk', 'DejaVu Sans', 'Noto Color Emoji', system-ui, sans-serif`;
  const maxTextW = panelW - Math.round(76 * scale);
  const centerX = px + panelW / 2;

  const baseSizes = lines.length === 1
    ? [Math.round(64 * scale)]
    : lines.length === 2
      ? [Math.round(58 * scale), Math.round(50 * scale)]
      : [Math.round(48 * scale), Math.round(44 * scale), Math.round(40 * scale)];

  const minSizes = lines.map(() => Math.round(24 * scale));
  const fitted = lines.map((line, i) => fitLineFontSize(ctx, line, maxTextW, baseSizes[i], minSizes[i], fontStack));

  const lineGap = Math.round(14 * scale);
  const totalTextH = fitted.reduce((sum, sz) => sum + sz * 1.08, 0) + lineGap * (lines.length - 1);
  let cursorY = py + (panelH - totalTextH) / 2;

  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;

  lines.forEach((line, i) => {
    const sz = fitted[i];
    ctx.font = `900 ${sz}px ${fontStack}`;
    const drawY = cursorY;

    // Glow shadow pass
    ctx.save();
    ctx.shadowColor = i === 0 ? theme.glow : 'rgba(0,0,0,0.85)';
    ctx.shadowBlur = Math.round((i === 0 ? 18 : 12) * scale);
    ctx.shadowOffsetY = Math.round(4 * scale);
    ctx.strokeStyle = theme.stroke;
    ctx.lineWidth = Math.max(4, Math.round(sz * 0.16));
    ctx.strokeText(line, centerX, drawY);
    ctx.restore();

    // Sharp solid fill pass
    ctx.fillStyle = i === 0 ? theme.line1Fill : theme.line2Fill;
    ctx.fillText(line, centerX, drawY);

    cursorY += sz * 1.08 + lineGap;
  });

  return canvas;
}

/**
 * Generates transparent PNG bytes of the styled hook banner for FFmpeg overlay.
 */
export async function renderHookPngBytes(options) {
  const canvas = renderHookCanvas(options);
  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not export hook PNG'))), 'image/png');
  });
  return {
    bytes: new Uint8Array(await blob.arrayBuffer()),
    width: canvas.width,
    height: canvas.height,
    dataUrl: canvas.toDataURL('image/png')
  };
}

/**
 * Computes real-time animation transform state for preview playback (mirrors FFmpeg expressions).
 * Returns { opacity, scale, offsetX, offsetY } at clip time t (in seconds).
 */
export function computeHookAnimState(t, duration = 2.6, outputHeight = 1920) {
  const dur = Math.max(1.2, Number(duration) || 2.6);
  if (t < 0 || t > dur) {
    return { opacity: 0, scale: 0.9, offsetX: 0, offsetY: -12 };
  }

  const exitStart = Math.max(0.6, dur - 0.34);
  let opacity = 1;
  if (t < 0.20) {
    opacity = Math.max(0, t / 0.20);
  } else if (t > exitStart) {
    opacity = Math.max(0, 1 - (t - exitStart) / 0.34);
  }

  let scale = 1;
  if (t < 0.18) {
    scale = 0.72 + 0.35 * (t / 0.18);
  } else if (t < 0.32) {
    scale = 1.07 - 0.07 * ((t - 0.18) / 0.14);
  } else if (t > exitStart) {
    scale = 1.02 - 0.10 * ((t - exitStart) / 0.34);
  } else {
    scale = 1.0 + 0.024 * Math.sin((t - 0.32) * 1.8);
  }

  const unit = outputHeight / 1920;
  let offsetX = 0;
  let offsetY = 0;
  if (t < 0.20) {
    const p = 1 - t / 0.20;
    offsetY = -56 * unit * p * p;
  } else if (t > exitStart) {
    const p = (t - exitStart) / 0.34;
    offsetY = -42 * unit * p * p;
  }

  // Subtle impact shake right after pop-in lands
  if (t >= 0.17 && t <= 0.44) {
    const dt = t - 0.17;
    const damp = Math.exp(-dt * 11);
    offsetX = 14 * unit * Math.sin(dt * 72) * damp;
    offsetY += 6 * unit * Math.cos(dt * 64) * damp;
  }

  return { opacity, scale, offsetX, offsetY };
}
