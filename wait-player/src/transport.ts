import { SmoothLoop } from './smooth-loop.ts';
import { holdGain } from './loop-envelope.ts';

type Range = { start: number; end: number };
type Stretch = AudioWorkletNode & {
  latency(): Promise<number>;
  schedule(options: { active: boolean; semitones: number }): Promise<void>;
  configure(options: { blockMs: number; splitComputation: boolean }): Promise<void>;
};

export function pitchShift(rate: number, locked: boolean, transpose: number, cents: number, buffered: boolean) {
  // Native streaming already honors preservesPitch. A buffer resamples with rate.
  return transpose + cents / 100 - (buffered && locked ? 12 * Math.log2(rate) : 0);
}

export function wrappedTime(position: number, range?: Range) {
  if (!range) return position;
  const { start, end } = range;
  return position < start ? start : start + (position - start) % (end - start);
}

// Crossfade the last 3 ms into the samples immediately preceding the start.
// This preserves the exact period and leaves the original recording untouched.
export function loopClip(context: BaseAudioContext, buffer: AudioBuffer, start: number, end: number) {
  const rate = buffer.sampleRate;
  const first = Math.min(buffer.length - 1, Math.round(start * rate));
  const length = Math.max(1, Math.min(buffer.length, Math.round(end * rate)) - first);
  const clip = context.createBuffer(buffer.numberOfChannels, length, rate);
  const fade = Math.min(Math.round(rate * .003), Math.floor(length / 8));
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const source = buffer.getChannelData(ch), data = clip.getChannelData(ch);
    data.set(source.subarray(first, first + length));
    // If the clip starts at the file boundary, correct only the jump. This
    // leaves already periodic audio intact without fading out on every lap.
    const jump = data[0] - (data[length - 1] + (data[1] - data[0]));
    for (let i = 1; i <= fade; i++) {
      const mix = .5 + .5 * Math.cos(Math.PI * i / fade);
      const correction = first >= fade ? source[first - i] - data[length - i] : jump;
      data[length - i] = Math.max(-1, Math.min(1, data[length - i] + correction * mix));
    }
  }
  return clip;
}

export class Transport {
  readonly fallback: SmoothLoop;
  private context!: AudioContext;
  private stream!: GainNode;
  private level!: GainNode;
  private bus!: GainNode;
  private stretch?: Stretch;
  private loading?: Promise<void>;
  private deferredRate = 0;
  private failed = false;
  private shift = 0;
  private latency = 0;
  private buffer?: AudioBuffer;
  private file?: File;
  private request?: Range & { controller: AbortController };
  private region?: { buffer: AudioBuffer; from: number };
  private clip?: Range & { audio: AudioBuffer };
  private voice?: { source: AudioBufferSourceNode; gain: GainNode; when: number; offset: number; rate: number; range?: Range };
  private transpose = 0;
  private cents = 0;
  private volume = 1;
  private media: HTMLVideoElement;
  private range: () => Range | undefined;
  private ended: () => void;
  private error: () => void;
  constructor(media: HTMLVideoElement, range: () => Range | undefined, ended: () => void, error: () => void) {
    this.media = media; this.range = range; this.ended = ended; this.error = error;
    this.fallback = new SmoothLoop(media, () => this.voice ? undefined : range(), undefined, undefined, context => {
      this.context = context;
      this.bus = context.createGain();
      this.bus.connect(context.destination);
      this.stream = context.createGain();
      this.stream.connect(this.bus);
      this.level = context.createGain();
      this.level.connect(this.bus);
      this.setVolume(this.volume);
      return this.stream;
    });
  }
  get paused() { return !this.voice && this.media.paused; }
  get buffered() { return !!this.voice; }
  get time() {
    const v = this.voice;
    return v ? wrappedTime(v.offset + (this.context.currentTime - v.when) * v.rate, v.range) : this.media.currentTime;
  }
  setVolume(volume: number) {
    this.volume = volume;
    if (this.level) {
      this.level.gain.value = this.media.muted ? 0 : volume;
      // iOS may ignore media.volume while the system owns the volume control.
      if (!this.voice) this.stream.gain.value = this.streamLevel();
    }
  }
  private streamLevel() {
    return this.media.volume === 1 ? this.volume : 1;
  }
  setRecording(buffer?: AudioBuffer, file?: File) {
    this.request?.controller.abort();
    this.request = this.region = this.clip = undefined;
    this.buffer = buffer;
    this.file = file;
    if (buffer || file) this.syncRange();
  }
  private readRange(range?: Range) {
    if (!this.file || (this.request?.start === range?.start && this.request?.end === range?.end)) return;
    this.request?.controller.abort();
    this.request = this.region = this.clip = undefined;
    if (!range || range.end - range.start > 60) return;
    const file = this.file, { start, end } = range;
    const controller = new AbortController();
    this.request = { start, end, controller };
    void import('./region').then(({ readRegion }) => readRegion(file, start, end, controller.signal))
      .then(region => {
        if (!controller.signal.aborted && region) {
          this.region = region;
          this.syncRange();
        }
      }).catch(() => { /* Keep the native seek fallback when WebCodecs cannot read this format. */ });
  }
  private loadStretch() {
    if (!this.loading) this.loading = (async () => {
      const url = '/wait/stretch.mjs';
      const factory = (await import(/* @vite-ignore */ url)).default;
      factory.moduleUrl = url;
      const node: Stretch = await Promise.race([
        factory(this.context),
        new Promise((_, reject) => window.setTimeout(reject, 5000)),
      ]);
      await node.configure({ blockMs: 120, splitComputation: true });
      this.latency = await node.latency();
      node.onprocessorerror = () => this.unavailable();
      this.stretch = node;
    })().catch(() => this.unavailable());
    return this.loading;
  }
  private unavailable() {
    this.failed = true;
    if (this.shift) {
      this.bus.disconnect();
      this.bus.connect(this.context.destination);
      this.shift = 0;
    }
    // Native playback can still preserve speed-independent pitch.
    if (this.voice && this.media.preservesPitch && this.media.playbackRate !== 1) this.resumeStream(this.time);
    this.error();
  }
  private desired(buffered: boolean) {
    return pitchShift(this.media.playbackRate, this.media.preservesPitch, this.transpose, this.cents, buffered);
  }
  private route() {
    const shift = this.desired(this.buffered);
    if (this.failed || this.shift === shift) return;
    if (!this.stretch) {
      void this.loadStretch().then(() => { if (!this.paused) this.route(); });
      return;
    }
    if (!this.shift || !shift) {
      this.bus.disconnect();
      this.stretch.disconnect();
      if (shift) {
        this.bus.connect(this.stretch);
        this.stretch.connect(this.context.destination);
      } else this.bus.connect(this.context.destination);
    }
    this.shift = shift;
    void this.stretch.schedule({ active: !!shift, semitones: shift });
  }
  settings(transpose: number, cents: number) {
    this.transpose = transpose; this.cents = cents;
    if (this.paused) return;
    const v = this.voice;
    // Keep the old speed until the processor is ready, avoiding a detuned
    // burst on the very first speed change.
    const revision = ++this.deferredRate;
    if (v && this.desired(true) && !this.stretch && !this.failed) {
      void this.loadStretch().then(() => {
        if (revision === this.deferredRate && this.voice === v) this.settings(this.transpose, this.cents);
      });
      return;
    }
    if (v && this.failed && this.media.preservesPitch && this.media.playbackRate !== 1) {
      this.resumeStream(this.time);
      return;
    }
    if (v && v.rate !== this.media.playbackRate) {
      v.offset = this.time; v.when = this.context.currentTime;
      v.rate = v.source.playbackRate.value = this.media.playbackRate;
    }
    this.route();
  }
  private canBuffer() {
    return (this.buffer || this.region) && (!this.desired(true) || this.stretch && !this.failed);
  }
  prepare() { return this.fallback.prepare(); }
  async play(position: number, valid: () => boolean) {
    if (this.desired(!!(this.buffer || this.region)) && !this.failed && !this.stretch) {
      await this.loadStretch();
      if (!valid()) return;
      position = this.media.currentTime;
    }
    if (this.canBuffer()) this.start(position);
    else {
      this.stream.gain.value = this.streamLevel();
      this.route();
    }
    if (!this.voice || this.media.videoWidth) {
      try { await this.media.play(); }
      catch (error) {
        // Decoding may have finished and promoted an audio-only loop while
        // native play() was pending. Its pause must not cancel the new voice.
        if (!this.voice || this.media.videoWidth) throw error;
      }
    }
  }
  private resumeStream(position: number) {
    this.release();
    this.media.currentTime = position;
    this.stream.gain.value = this.streamLevel();
    this.route();
    void this.media.play().catch(() => { if (this.paused) this.ended(); });
  }
  private start(position: number) {
    const buffer = this.buffer ?? this.region?.buffer, ctx = this.context, range = this.range();
    if (!buffer) {
      // Leaving a decoded excerpt returns control to the streaming decoder.
      this.resumeStream(position);
      return;
    }
    this.fallback.reset();
    this.release();
    this.stream.gain.value = 0;
    if (!this.media.videoWidth && !this.media.paused) this.media.pause();
    const source = ctx.createBufferSource(), gain = ctx.createGain();
    let offset = wrappedTime(position, range);
    // Bound the extra allocation for unusually long loops.
    if (range && range.end - range.start <= 60) {
      if (!this.clip || this.clip.start !== range.start || this.clip.end !== range.end) {
        const from = this.region?.from ?? 0;
        this.clip = { start: range.start, end: range.end, audio: loopClip(ctx, buffer, range.start - from, range.end - from) };
      }
      source.buffer = this.clip.audio;
      offset -= range.start;
    } else {
      source.buffer = buffer;
      if (range) { source.loopStart = range.start; source.loopEnd = Math.min(range.end, buffer.duration); }
    }
    source.loop = !!range;
    source.playbackRate.value = this.media.playbackRate;
    source.connect(gain); gain.connect(this.level);
    const when = ctx.currentTime;
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(1, when + .004);
    this.voice = { source, gain, when, offset: wrappedTime(position, range), rate: this.media.playbackRate, range: range && { start: range.start, end: range.end } };
    this.route();
    source.onended = () => {
      if (this.voice?.source !== source) return;
      this.voice = undefined;
      this.media.pause(); this.media.currentTime = this.media.duration;
      this.ended();
    };
    source.start(when, offset);
  }
  private release() {
    if (!this.voice) return;
    const { source, gain } = this.voice, now = this.context.currentTime;
    this.voice = undefined;
    source.onended = null;
    holdGain(gain.gain, now);
    gain.gain.linearRampToValueAtTime(0, now + .004);
    source.stop(now + .004);
  }
  pause() {
    const position = this.time, playing = !this.paused;
    this.release(); this.fallback.reset(); this.media.pause();
    // Pin the live position before WebKit reports an older paused AAC seek.
    if (playing && Number.isFinite(this.media.duration)) this.media.currentTime = Math.min(position, this.media.duration);
  }
  seek(seconds: number) {
    if (this.paused) this.fallback.reset();
    else this.fallback.cancel();
    this.media.currentTime = seconds;
    this.readRange(this.range());
    if (this.voice) this.start(seconds);
    else this.syncRange();
  }
  syncRange() {
    const range = this.range(), old = this.voice?.range;
    this.readRange(range);
    if (this.paused) return;
    if (this.voice) {
      if (range?.start !== old?.start || range?.end !== old?.end) this.start(this.time);
    } else if (range && this.canBuffer()) this.start(this.time);
    else {
      if (range && (this.buffer || this.region) && !this.stretch && !this.failed) {
        void this.loadStretch().then(() => this.syncRange());
      }
      this.fallback.check();
    }
  }
  tick() {
    if (!this.voice) { this.fallback.check(); return; }
    // Video follows the audio clock. A slow keyframe seek cannot stall a loop.
    if (!this.media.videoWidth || this.media.seeking) return;
    const { when, offset, rate, range } = this.voice;
    const elapsed = this.context.currentTime - when - (this.shift ? this.latency : 0);
    const target = wrappedTime(offset + Math.max(0, elapsed) * rate, range);
    if (Math.abs(target - this.media.currentTime) > .075 || this.media.ended) {
      this.media.currentTime = target;
      if (this.media.paused) {
        const voice = this.voice;
        void this.media.play().catch(() => {
          if (voice === this.voice) { this.pause(); this.ended(); }
        });
      }
    }
  }
}
