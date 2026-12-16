// Run against a built local site. Probe the actual rendered signal before a
// silent output gain, so the test doesn't need speakers or microphone access.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';

const url = new URL('/?mode=wait', process.env.WAIT_ORIGIN || 'http://127.0.0.1:8087');
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
    page.setDefaultTimeout(10000);
    await page.addInitScript(() => {
      const connect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function (target, ...args) {
        if (target !== this.context.destination) return connect.call(this, target, ...args);
        const probe = window.probe = this.context.createAnalyser();
        probe.fftSize = 8192; probe.smoothingTimeConstant = 0;
        const mute = this.context.createGain();
        mute.gain.value = 0;
        connect.call(probe, mute);
        connect.call(mute, target);
        return connect.call(this, probe, ...args);
      };
    });
    await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    const root = page.locator('#wait-view');
    await root.locator('#play').waitFor();
    await page.evaluate(() => {
      const rate = 44100, count = rate * 16;
      const bytes = new ArrayBuffer(44 + count * 2), data = new DataView(bytes);
      const tag = (at, text) => new Uint8Array(bytes, at, text.length).set(new TextEncoder().encode(text));
      tag(0, 'RIFF'); tag(8, 'WAVEfmt '); tag(36, 'data');
      for (const [at, n] of [[4, 36 + count * 2], [16, 16], [24, rate], [28, 2 * rate], [40, count * 2]]) data.setUint32(at, n, true);
      for (const [at, n] of [[20, 1], [22, 1], [32, 2], [34, 16]]) data.setUint16(at, n, true);
      for (let i = 0; i < count; i++) data.setInt16(44 + 2 * i, 10000 * Math.sin(2 * Math.PI * 440 * i / rate), true);
      const files = new DataTransfer();
      files.items.add(new File([bytes], '440.wav', { type: 'audio/wav' }));
      window.el = selector => document.querySelector('#wait-view').shadowRoot.querySelector(selector);
      el('#file-input').files = files.files;
      el('#file-input').dispatchEvent(new Event('change'));
    });
    await page.waitForFunction(() => el('#tuning').textContent === 'no clear tuning');
    await root.locator('#wave-zoom-in').click();
    await page.keyboard.press('r');
    await root.locator('[data-time=end]').fill('0.250');
    await page.keyboard.press('Enter');
    await page.keyboard.press('l');
    await page.keyboard.press('Space');
    await page.waitForFunction(() => window.probe && el('#play-label').textContent === 'pause');
    for (const shifted of [false, true]) {
      if (shifted) {
        await root.locator('[data-speed="75"]').tap();
        await root.locator('#transpose-up').tap();
      }
      const result = await page.evaluate(async () => {
        await new Promise(resolve => setTimeout(resolve, 600));
        const samples = new Float32Array(probe.fftSize);
        const bins = new Float32Array(probe.frequencyBinCount);
        let longestSilence = 0, wraps = 0, last = 0, frequency = 0, reads = 0;
        const start = performance.now();
        while (performance.now() - start < 1500) {
          probe.getFloatTimeDomainData(samples);
          let quiet = 0;
          for (let i = 0; i < samples.length; i++) {
            quiet = Math.abs(samples[i]) < .001 ? quiet + 1 : 0;
            longestSilence = Math.max(longestSilence, quiet);
          }
          probe.getFloatFrequencyData(bins);
          const k = bins.indexOf(Math.max(...bins));
          const left = bins[k - 1] - bins[k], right = bins[k + 1] - bins[k];
          frequency += (k + .5 * (left - right) / (left + right)) * probe.context.sampleRate / samples.length;
          const position = Number(el('#seek').value);
          if (position < last) wraps++;
          last = position; reads++;
          await new Promise(resolve => setTimeout(resolve, 30));
        }
        const rate = probe.context.sampleRate;
        return { wraps, silenceMs: longestSilence * 1000 / rate, hz: frequency / reads };
      });
      console.log(engine.name(), shifted ? '75%, +1 st' : '100%', result);
      assert.ok(result.wraps >= 3);
      assert.ok(result.silenceMs < 1);
      assert.ok(Math.abs(result.hz - (shifted ? 466.16 : 440)) < 3);
    }
    await page.keyboard.press('Space');
    assert.equal(await root.locator('#play-label').textContent(), 'play');
  } finally { await browser.close(); }
}
