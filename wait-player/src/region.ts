import { ALL_FORMATS, AudioBufferSink, BlobSource, Input } from 'mediabunny';

// Large recordings stay streamed. Decode just the selected phrase plus a
// little pre-roll, so a one-hour video needn't fit in phone memory as PCM.
export async function readRegion(file: Blob, start: number, end: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const dispose = () => input.dispose();
  signal.addEventListener('abort', dispose, { once: true });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track || !await track.canDecode()) return;
    const from = Math.max(0, start - .1);
    let result: AudioBuffer | undefined, written = 0;
    for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers(from, end)) {
      signal.throwIfAborted();
      const { sampleRate, numberOfChannels } = buffer;
      if (numberOfChannels > 2 || sampleRate > 96000) return;
      result ??= new AudioBuffer({ sampleRate, numberOfChannels, length: Math.ceil((end - from) * sampleRate) });
      const offset = Math.round((timestamp - from) * sampleRate);
      if (sampleRate !== result.sampleRate || numberOfChannels !== result.numberOfChannels || offset > written + 2) return;
      for (let ch = 0; ch < numberOfChannels; ch++) {
        const samples = buffer.getChannelData(ch).subarray(Math.max(0, -offset));
        if (samples.length && offset < result.length) result.copyToChannel(samples, ch, Math.max(0, offset));
      }
      written = Math.max(written, offset + buffer.length);
    }
    if (result && written >= result.length - 2) return { buffer: result, from };
  } finally {
    signal.removeEventListener('abort', dispose);
    dispose();
  }
}
