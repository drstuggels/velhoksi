import test from 'node:test';
import assert from 'node:assert/strict';
import { correction, estimateTuning, sampleTrack } from '../src/tuning.ts';

function phrase(offset: number, second = offset, notes = [0, 3, 5, 7, 10, 12]) {
  const rate = 22050, samples = new Float32Array(rate * 24);
  for (let i = 0; i < samples.length; i++) {
    const t = i / rate, cents = t < 12 ? offset : second;
    const phase = 2 * Math.PI * 440 * 2 ** ((notes[Math.floor(t) % notes.length] + cents / 100) / 12) * t;
    samples[i] = .45 * Math.sin(phase) + .2 * Math.sin(phase * 2) + .12 * Math.sin(phase * 3);
  }
  return sampleTrack(samples, rate);
}

test('consistent sharp and flat recordings get opposite signed corrections', () => {
  for (const cents of [-32, -18, 19, 38]) {
    const result = estimateTuning(phrase(cents));
    assert.ok(result !== null && Math.abs(result - cents) <= 1);
    assert.equal(correction(result), -result);
  }
});

test('near concert pitch, drift, halfway tuning and sparse material do not prompt', () => {
  for (const cents of [0, -6, 10, 49, -48]) assert.equal(correction(estimateTuning(phrase(cents))), null);
  assert.equal(estimateTuning(phrase(-24, 21)), null);
  assert.equal(estimateTuning(phrase(22, 22, [0])), null);
  assert.equal(estimateTuning(sampleTrack(new Float32Array(2 * 44100), 44100)), null);
  const silence = phrase(0); silence.samples.fill(0);
  assert.equal(estimateTuning(silence), null);
  let seed = 42;
  for (let i = 0; i < silence.samples.length; i++) {
    seed = Math.imul(1664525, seed) + 1013904223 | 0;
    silence.samples[i] = seed / 2 ** 31;
  }
  assert.equal(estimateTuning(silence), null);
});
