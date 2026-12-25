// Editing style presets: Sports, Documentary, Viral
// Each preset maps 1:1 between live CSS preview and FFmpeg filtergraph + ASS subtitle styling.

export const EDIT_STYLES = {
  sports: {
    id: 'sports',
    name: 'Sports',
    tagline: 'Punchy contrast, bold amber callouts & driving beat',
    swatchLabel: 'SPT',
    swatchBg: 'linear-gradient(160deg, #271a06, #5e3804)',
    swatchText: '#ffb020',
    accentHex: '#ffb020',
    accentBg: '#ffb020',
    accentInk: '#111214',
    hookColor: '&H0020B0FF', // ASS BGR: #FFB020
    hookTextColor: '&H00141211',
    captionPrimary: '&H00FFFFFF',
    captionHighlight: '&H0020B0FF', // #FFB020
    captionOutline: '&H0008080A',
    captionBack: '&H8008080A',
    captionBorderStyle: 1, // Outline + shadow
    captionOutlinePx: 5,
    captionFontSize: 70,
    captionUpper: true,
    wordsPerCue: 3,
    cssFilter: 'contrast(1.14) saturate(1.22) brightness(1.03)',
    vignetteOpacity: 0.25,
    ffmpegColorFilter: 'eq=contrast=1.14:saturation=1.22:brightness=0.02,unsharp=5:5:0.75:5:5:0.0',
    ffmpegVignette: false,
    musicMood: 'sports',
    musicDefaultVol: 0.22,
    tags: ['High Contrast', 'Fast Cuts', 'Driving Beat'],
    hookTemplates: [
      'WAIT FOR THIS MOMENT',
      'UNBELIEVABLE PLAY',
      'THE CLUTCH SEQUENCE',
      'NO ONE SAW THIS COMING'
    ],
    hashtags: ['#Shorts', '#Sports', '#Highlights', '#Clutch', '#GameTime', '#ViralSports']
  },
  documentary: {
    id: 'documentary',
    name: 'Documentary',
    tagline: 'Filmic warm grade, subtle vignette & clean narrative captions',
    swatchLabel: 'DOC',
    swatchBg: 'linear-gradient(160deg, #161d26, #2d3e4f)',
    swatchText: '#f4f1ea',
    accentHex: '#4da3ff',
    accentBg: '#1b2633',
    accentInk: '#f4f5f7',
    hookColor: '&H0033261B', // ASS BGR dark slate
    hookTextColor: '&H00F0F4F8',
    captionPrimary: '&H00F3F1EC',
    captionHighlight: '&H00FFA34D', // warm sky accent
    captionOutline: '&H000C0D10',
    captionBack: '&H96101216',
    captionBorderStyle: 3, // Clean opaque box
    captionOutlinePx: 14,
    captionFontSize: 58,
    captionUpper: false,
    wordsPerCue: 5,
    cssFilter: 'contrast(1.07) saturate(0.86) sepia(0.08) brightness(0.98)',
    vignetteOpacity: 0.52,
    ffmpegColorFilter: 'eq=contrast=1.07:saturation=0.86:brightness=-0.01:gamma=0.98,colorbalance=rs=0.03:bs=-0.03',
    ffmpegVignette: true,
    musicMood: 'documentary',
    musicDefaultVol: 0.20,
    tags: ['Filmic Grade', 'Clean Box Subs', 'Ambient Score'],
    hookTemplates: [
      'Here is what really happened',
      'The untold story behind this',
      'Few people ever notice this',
      'Why this moment changed everything'
    ],
    hashtags: ['#Shorts', '#Documentary', '#Storytime', '#TrueStory', '#DeepDive', '#Facts']
  },
  viral: {
    id: 'viral',
    name: 'Viral',
    tagline: 'Vivid pop color, oversized captions & scroll-stopping hook',
    swatchLabel: 'VRL',
    swatchBg: 'linear-gradient(160deg, #2d0e06, #8f260b)',
    swatchText: '#ffffff',
    accentHex: '#ff5a26',
    accentBg: '#ff5a26',
    accentInk: '#ffffff',
    hookColor: '&H00265AFF', // ASS BGR: #FF5A26
    hookTextColor: '&H00FFFFFF',
    captionPrimary: '&H00FFFFFF',
    captionHighlight: '&H00265AFF', // #FF5A26
    captionOutline: '&H000A0A0D',
    captionBack: '&H800A0A0D',
    captionBorderStyle: 1,
    captionOutlinePx: 6,
    captionFontSize: 76,
    captionUpper: true,
    wordsPerCue: 2,
    cssFilter: 'contrast(1.12) saturate(1.28) brightness(1.05)',
    vignetteOpacity: 0.14,
    ffmpegColorFilter: 'eq=contrast=1.12:saturation=1.28:brightness=0.03,unsharp=5:5:0.5:5:5:0.0',
    ffmpegVignette: false,
    musicMood: 'viral',
    musicDefaultVol: 0.24,
    tags: ['Pop Color', 'Big Captions', 'Hook Banner'],
    hookTemplates: [
      'STOP SCROLLING',
      'WATCH TILL THE END',
      'I CANNOT BELIEVE THIS',
      'WAIT FOR IT...'
    ],
    hashtags: ['#Shorts', '#Viral', '#Trending', '#MustWatch', '#FYP', '#Explore']
  }
};

export const STYLE_LIST = [EDIT_STYLES.sports, EDIT_STYLES.documentary, EDIT_STYLES.viral];

export function getStyle(id) {
  return EDIT_STYLES[id] || EDIT_STYLES.viral;
}
