import FFT from 'fft.js';

// Sample snippets across the entire track. Transfer only these to the worker.
const size = 4096, sections = 6, perSection = 32;
export function sampleTrack(channel: Float32Array, sampleRate: number) {
  const stride = Math.max(1, Math.round(sampleRate / 11025));
  const count = Math.min(sections * perSection, Math.floor(channel.length / (stride * size)));
  const samples = new Float32Array(size * count);
  for (let frame = 0; frame < count; frame++) {
    let pos = Math.floor((frame + .5) * channel.length / count - size * stride / 2);
    for (let j = 0; j < size; j++) {
      let sum = 0;
      for (let k = 0; k < stride; k++) sum += channel[pos++];
      samples[frame * size + j] = sum / stride;
    }
  }
  return { samples, rate: sampleRate / stride };
}

type Peak = { cents: number; weight: number; note: number; frame: number };
const unit = 2 * Math.PI / 100;
function consensus(peaks: Peak[]) {
  let x = 0, y = 0, total = 0;
  for (const { cents, weight } of peaks) {
    x += weight * Math.cos(cents * unit);
    y += weight * Math.sin(cents * unit);
    total += weight;
  }
  // Refine the mode without letting drums, bends or distant overtones pull
  // the estimate towards another pitch class.
  let offset = Math.atan2(y, x) / unit;
  for (let pass = 0; pass < 3 && total; pass++) {
    let mass = 0, shift = 0;
    for (const p of peaks) {
      const delta = (p.cents - offset + 150) % 100 - 50;
      const weight = p.weight * Math.exp(-(delta ** 2) / 200);
      shift += delta * weight;
      mass += weight;
    }
    offset = (offset + shift / mass + 150) % 100 - 50;
  }
  return { offset, strength: total ? Math.hypot(x, y) / total : 0 };
}

// Estimate the common offset from the nearest equal-tempered note, never the
// intended key. A weak vote, drift or an ambiguous half-step means abstain.
export function estimateTuning({ samples, rate }: ReturnType<typeof sampleTrack>): number | null {
  const frames = samples.length / size;
  if (frames < 30) return null;
  const fft = new FFT(size * 2), input = new Float64Array(size * 2), output = fft.createComplexArray();
  const window = Float64Array.from({ length: size }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / size));
  const hz = rate / (2 * size), spectrum = new Float64Array(Math.ceil(1400 / hz) + 2);
  const votes: Peak[] = [];
  for (let frame = 0; frame < frames; frame++) {
    for (let i = 0; i < size; i++) input[i] = samples[frame * size + i] * window[i];
    fft.realTransform(output, input);
    let largest = 0;
    for (let k = 0; k < spectrum.length; k++) {
      spectrum[k] = Math.hypot(output[k * 2], output[k * 2 + 1]);
      if (k * hz >= 100) largest = Math.max(largest, spectrum[k]);
    }
    if (largest < .2) continue;
    const peaks: Peak[] = [];
    for (let k = Math.ceil(100 / hz); k < spectrum.length - 1; k++) {
      const mag = spectrum[k];
      if (mag < largest * .14 || mag <= spectrum[k-1] || mag <= spectrum[k+1]) continue;
      // Parabolic interpolation in log magnitude for sub-bin precision.
      const a = Math.log(spectrum[k-1] / mag), b = Math.log(spectrum[k+1] / mag);
      const note = 12 * Math.log2((k + .5 * (a - b) / (a + b)) * hz / 440);
      peaks.push({ note: Math.round(note), cents: (note - Math.round(note)) * 100, weight: mag / largest, frame });
    }
    // A loud chord should not outvote an entire passage.
    const top = peaks.sort((a,b) => b.weight - a.weight).slice(0, 8);
    const total = top.reduce((n, p) => n + p.weight, 0);
    for (const p of top) votes.push({ ...p, weight: p.weight / total });
  }
  const { offset, strength } = consensus(votes);
  if (strength < .46 || Math.abs(offset) > 44) return null;
  const close = votes.filter(p => Math.abs(p.cents - offset) <= 10);
  if (new Set(close.map(p => p.frame)).size < frames * .6 || new Set(close.map(p => (p.note + 48) % 12)).size < 4) return null;
  let agreeing = 0;
  for (let i = 0; i < sections; i++) {
    const part = consensus(votes.filter(v => Math.floor(v.frame * sections / frames) === i));
    if (part.strength < .45) continue;
    if (Math.abs(part.offset - offset) > 8) return null;
    agreeing++;
  }
  return agreeing >= 5 ? Math.round(offset) : null;
}

export function correction(offset: number | null) {
  return offset !== null && Math.abs(offset) >= 15 ? -offset : null;
}
