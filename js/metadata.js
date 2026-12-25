// Local offline YouTube Shorts metadata generator (Titles, Description, Hashtags)
// Zero paid APIs or external LLM calls required.

import { getStyle } from './styles.js';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'from', 'they', 'them', 'been', 'will', 'would',
  'could', 'should', 'what', 'when', 'where', 'which', 'about', 'into', 'just', 'like',
  'more', 'most', 'only', 'over', 'such', 'than', 'then', 'there', 'their', 'these',
  'those', 'very', 'also', 'back', 'down', 'even', 'here', 'know', 'made', 'make',
  'many', 'much', 'need', 'next', 'some', 'take', 'time', 'turn', 'want', 'well', 'yeah',
  'okay', 'going', 'gonna', 'right', 'really', 'thing', 'things', 'because', 'after',
  'before', 'again', 'while', 'still', 'every', 'other', 'first', 'last', 'don', 'can',
  'its', 'it', 'we', 'our', 'he', 'she', 'his', 'her', 'who', 'how', 'why', 'out', 'all',
  'required', 'built', 'watch', 'runs', 'real', 'zero', 'fees', 'locally', 'inside'
]);

function titleCase(str) {
  return str
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

function cleanFileTopic(filename = '') {
  return filename
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b(vid|video|mov|mp4|clip|export|screen|recording|pxl|img|dji|\d{4,})\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractKeywords(text = '', limit = 6) {
  const counts = new Map();
  const tokens = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));

  for (const t of tokens) {
    counts.set(t, (counts.get(t) || 0) + 1);
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, limit)
    .map(([word]) => word);
}

export function generateHookFromTranscript(cues = [], styleId = 'viral', moment = null) {
  const style = getStyle(styleId);
  const transcript = cues.map((c) => c.text).join(' ').trim();
  const keywords = extractKeywords(transcript, 3);

  // If transcript contains a punchy short opening sentence, adapt it
  if (cues.length > 0) {
    const first = cues[0].text.trim().replace(/[.!?]+$/, '');
    const words = first.split(/\s+/);
    if (words.length >= 3 && words.length <= 7) {
      return style.captionUpper ? first.toUpperCase() : first;
    }
  }

  if (keywords.length >= 2) {
    const pair = `${keywords[0]} ${keywords[1]}`;
    if (styleId === 'sports') return `INSANE ${pair.toUpperCase()} MOMENT`;
    if (styleId === 'documentary') return `The story behind ${pair}`;
    return `WAIT FOR THIS ${pair.toUpperCase()}!`;
  }

  // Fallback to deterministic style template based on moment peak energy
  const templates = style.hookTemplates;
  const idx = moment ? Math.floor((moment.score || 0) * 10) % templates.length : 0;
  return templates[idx];
}

export function generateYouTubeMetadata({
  cues = [],
  styleId = 'viral',
  hookText = '',
  filename = '',
  duration = 28,
  startSec = 0
}) {
  const style = getStyle(styleId);
  const fullText = cues.map((c) => c.text).join(' ').trim();
  const keywords = extractKeywords(fullText, 5);
  const fileTopic = cleanFileTopic(filename);
  const primaryTopic = keywords.length > 0
    ? titleCase(keywords.slice(0, 2).join(' '))
    : (fileTopic ? titleCase(fileTopic.split(' ').slice(0, 3).join(' ')) : 'This Moment');

  const hookNice = hookText ? titleCase(hookText.replace(/[!?.]+$/, '')) : style.hookTemplates[0];

  const titles = styleId === 'sports'
    ? [
        `${hookNice} — ${primaryTopic} Highlight #Shorts`,
        `This ${primaryTopic} Play Changed Everything | Shorts`,
        `Watch Until the End: ${primaryTopic} Moment`
      ]
    : styleId === 'documentary'
      ? [
          `${hookNice}: ${primaryTopic} Explained`,
          `The Real Story Behind ${primaryTopic} #Shorts`,
          `What Most People Miss About ${primaryTopic}`
        ]
      : [
          `${hookNice} (${primaryTopic}) #Shorts`,
          `I Wasn't Ready For This ${primaryTopic} Moment!`,
          `Wait For The End... ${primaryTopic} #Shorts`
        ];

  const snippet = fullText
    ? fullText.slice(0, 175).replace(/\s+\S*$/, '') + (fullText.length > 175 ? '...' : '')
    : `${hookNice}. Edited vertically in 1080p directly on Android with automatic highlights and captions.`;

  const extraTags = keywords
    .map((k) => '#' + titleCase(k).replace(/\s+/g, ''))
    .filter((t) => t.length > 3);

  const uniqueTags = [...new Set([...style.hashtags, ...extraTags])].slice(0, 10);
  const durRounded = Math.round(duration);
  const mm = String(Math.floor(startSec / 60)).padStart(2, '0');
  const ss = String(Math.floor(startSec % 60)).padStart(2, '0');

  const description = [
    snippet,
    '',
    `Style: ${style.name} | Clip: ${durRounded}s (from ${mm}:${ss})`,
    'Subscribe for more short highlights every week.',
    '',
    uniqueTags.join(' ')
  ].join('\n');

  return {
    titles,
    description,
    hashtags: uniqueTags
  };
}
