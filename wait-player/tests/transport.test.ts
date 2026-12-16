import test from 'node:test';
import assert from 'node:assert/strict';
import { loopClip, wrappedTime, pitchShift } from '../src/transport.ts';

test('loop clock retains overshoot even if the UI sleeps through multiple wraps', () => {
  const range = { start: 5, end: 5.25 };
  assert.equal(wrappedTime(5.25, range), 5);
  assert.equal(wrappedTime(42.125, range), 5.125);
  assert.equal(wrappedTime(0, range), 5);
  assert.equal(wrappedTime(42.125), 42.125);
});

test('loop smoothing preserves the period, both channels and the original PCM', () => {
  function createBuffer(numberOfChannels: number, length: number, sampleRate: number) {
    const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    return { numberOfChannels, length, sampleRate, getChannelData: (n: number) => channels[n] } as AudioBuffer;
  }
  const context = { createBuffer } as BaseAudioContext;
  const input = createBuffer(2, 44100, 44100);
  for (const first of [0, .2]) {
    for (let i = 0; i < 2; i++) {
      const sign = i ? -1 : 1;
      input.getChannelData(i).fill(.35 * sign).fill(-.35 * sign, 22050);
    }
    const clip = loopClip(context, input, first, 1);
    assert.equal(clip.length, 44100 * (1 - first));
    for (let i = 0; i < 2; i++) {
      const channel = clip.getChannelData(i);
      assert.ok(Math.abs(channel.at(-1)! - channel[0]) < .001);
      assert.ok(Math.abs(input.getChannelData(i).at(-1)! - channel[0]) > .6);
      assert.ok(Math.abs(channel.at(-200)!) > .3);
    }
  }
});

test('rate compensation only applies to locked, resampled audio', () => {
  assert.equal(pitchShift(.5, true, 1, -25, true), 12.75);
  assert.equal(pitchShift(.5, false, 1, -25, true), .75);
  assert.equal(pitchShift(.5, true, 1, -25, false), .75);
  assert.equal(pitchShift(2, true, -2, 30, true), -13.7);
});
