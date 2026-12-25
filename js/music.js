// Built-in royalty-free procedural background music synthesizer (CC0-safe).
// Generates real 16-bit PCM WAV loops in the browser using OfflineAudioContext — zero downloads, zero copyright claims.

function encodeWav(audioBuffer) {
  const numChannels = audioBuffer.numberOfChannels;
  const sampleRate = audioBuffer.sampleRate;
  const numFrames = audioBuffer.length;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = numFrames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  const chData = [];
  for (let c = 0; c < numChannels; c++) chData.push(audioBuffer.getChannelData(c));

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let c = 0; c < numChannels; c++) {
      const sample = Math.max(-1, Math.min(1, chData[c][i]));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

function scheduleKick(ctx, dest, t, gainAmt = 0.55) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(140, t);
  osc.frequency.exponentialRampToValueAtTime(42, t + 0.14);
  gain.gain.setValueAtTime(gainAmt, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
  osc.connect(gain);
  gain.connect(dest);
  osc.start(t);
  osc.stop(t + 0.24);
}

function scheduleHat(ctx, dest, noiseBuf, t, gainAmt = 0.08) {
  const src = ctx.createBufferSource();
  src.buffer = noiseBuf;
  const filter = ctx.createBiquadFilter();
  filter.type = 'highpass';
  filter.frequency.value = 6500;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(gainAmt, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + 0.045);
  src.connect(filter);
  filter.connect(gain);
  gain.connect(dest);
  src.start(t);
  src.stop(t + 0.05);
}

function schedulePadChord(ctx, dest, freqs, start, dur, peak = 0.09) {
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(750, start);
  filter.frequency.linearRampToValueAtTime(1300, start + dur * 0.5);
  filter.frequency.linearRampToValueAtTime(620, start + dur);
  const env = ctx.createGain();
  env.gain.setValueAtTime(0.001, start);
  env.gain.linearRampToValueAtTime(peak, start + Math.min(0.8, dur * 0.2));
  env.gain.setValueAtTime(peak * 0.85, start + Math.max(0.8, dur - 0.8));
  env.gain.exponentialRampToValueAtTime(0.001, start + dur);
  filter.connect(env);
  env.connect(dest);

  for (const f of freqs) {
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = f;
    osc.connect(filter);
    osc.start(start);
    osc.stop(start + dur + 0.05);
  }
}

function scheduleBass(ctx, dest, freq, t, dur, gainAmt = 0.2) {
  const osc = ctx.createOscillator();
  const filter = ctx.createBiquadFilter();
  const gain = ctx.createGain();
  osc.type = 'sawtooth';
  osc.frequency.value = freq;
  filter.type = 'lowpass';
  filter.frequency.value = 260;
  gain.gain.setValueAtTime(gainAmt, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
  osc.connect(filter);
  filter.connect(gain);
  gain.connect(dest);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

const trackCache = new Map();

/**
 * Generates a 30-second WAV backing track matching the chosen mood.
 */
export async function generateBuiltInMusic(mood = 'viral', durationSec = 30) {
  const dur = Math.max(5, Math.min(35, Math.ceil(durationSec)));
  const key = `${mood}-${dur}`;
  if (trackCache.has(key)) return trackCache.get(key);

  const sampleRate = 22050; // lightweight mono WAV (~1.3 MB for 30s) — fast on Android
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new OfflineCtx(1, sampleRate * dur, sampleRate);

  const master = ctx.createGain();
  master.gain.setValueAtTime(0.001, 0);
  master.gain.linearRampToValueAtTime(0.82, 0.6);
  master.gain.setValueAtTime(0.82, Math.max(0.7, dur - 1.4));
  master.gain.linearRampToValueAtTime(0.001, dur);
  master.connect(ctx.destination);

  // Noise buffer for hats
  const noiseBuf = ctx.createBuffer(1, Math.floor(sampleRate * 0.1), sampleRate);
  const nd = noiseBuf.getChannelData(0);
  for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

  if (mood === 'sports') {
    const bpm = 126;
    const beat = 60 / bpm;
    const roots = [55, 55, 65.41, 49]; // A1, A1, C2, G1
    for (let t = 0, step = 0; t < dur; t += beat / 2, step++) {
      if (step % 2 === 0) {
        scheduleKick(ctx, master, t, step % 4 === 0 ? 0.56 : 0.42);
        const root = roots[Math.floor(step / 8) % roots.length];
        scheduleBass(ctx, master, root, t, beat * 0.45, 0.22);
      }
      scheduleHat(ctx, master, noiseBuf, t, step % 2 === 1 ? 0.09 : 0.045);
      if (step % 8 === 0) {
        const root = roots[Math.floor(step / 8) % roots.length] * 4;
        schedulePadChord(ctx, master, [root, root * 1.189, root * 1.498], t, beat * 4, 0.06);
      }
    }
  } else if (mood === 'documentary') {
    const chords = [
      [146.83, 174.61, 220.0], // Dm
      [130.81, 164.81, 196.0], // C
      [116.54, 146.83, 174.61], // Bb
      [110.0, 164.81, 220.0] // Asus/Am
    ];
    const bar = 4.2;
    for (let t = 0, i = 0; t < dur; t += bar, i++) {
      schedulePadChord(ctx, master, chords[i % chords.length], t, bar + 0.5, 0.14);
      scheduleBass(ctx, master, chords[i % chords.length][0] / 2, t, bar * 0.9, 0.16);
    }
    for (let t = 0; t < dur; t += 1.05) {
      scheduleKick(ctx, master, t, 0.18);
    }
  } else {
    // Viral punchy modern bounce
    const bpm = 114;
    const beat = 60 / bpm;
    const roots = [65.41, 73.42, 82.41, 55]; // C2, D2, E2, A1
    for (let t = 0, step = 0; t < dur; t += beat / 2, step++) {
      if (step % 8 === 0 || step % 8 === 3 || step % 8 === 6) {
        scheduleKick(ctx, master, t, 0.48);
      }
      if (step % 2 === 1) {
        scheduleHat(ctx, master, noiseBuf, t, 0.08);
      }
      if (step % 4 === 0) {
        const root = roots[Math.floor(step / 8) % roots.length];
        scheduleBass(ctx, master, root, t, beat * 0.7, 0.19);
      }
      if (step % 8 === 0) {
        const root = roots[Math.floor(step / 8) % roots.length] * 4;
        schedulePadChord(ctx, master, [root, root * 1.26, root * 1.498], t, beat * 3.8, 0.075);
      }
    }
  }

  const rendered = await ctx.startRendering();
  const blob = encodeWav(rendered);
  trackCache.set(key, blob);
  return blob;
}
