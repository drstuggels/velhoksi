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
    // Select a real timeline marker with the pointer. The button is replaced
    // and refocused on pointerup, which previously stole the next arrow key.
    await root.locator('[data-time=start]').fill('1');
    await page.keyboard.press('Enter');
    await page.keyboard.press('l');
    const times = () => root.locator('[data-time]').evaluateAll(fields => fields.map(field => field.value));
    const original = await times();
    for (const selector of ['.marker-body', '.range-handle.start', '.range-handle.end']) {
      await root.locator(selector).click();
      await page.keyboard.press('Shift+ArrowRight');
      assert.deepEqual(await times(), original, selector + ' changed a timestamp');
      assert.equal(Number(await root.locator('#seek').inputValue()), 4);
      await page.keyboard.press('Shift+ArrowLeft');
      assert.equal(Number(await root.locator('#seek').inputValue()), 1);
      assert.deepEqual(await times(), original);
      assert.equal(await root.locator('.mark-loop').getAttribute('aria-pressed'), 'true');
    }
    const box = await root.locator('.marker-body').boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 1, y);
    await page.mouse.up();
    assert.deepEqual(await times(), original, 'a slight wobble during selection must not edit the loop');
    await root.locator('[data-time=end]').fill('1.250');
    await page.keyboard.press('Enter');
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

    // After using the audio graph, a paused seek to the file end can emit
    // the same 'ended' event as natural playback. It must not wrap or play.
    await root.locator('#wave-zoom-fit').click();
    const seek = async seconds => page.evaluate(value => {
      el('#seek').value = value;
      el('#seek').dispatchEvent(new Event('input'));
    }, seconds);
    await seek(13);
    await page.keyboard.press('r');
    await page.keyboard.press('l');
    await page.keyboard.press('Shift+ArrowRight');
    await page.waitForFunction(() => el('#media').ended && !el('#media').seeking);
    await page.waitForTimeout(250); // Allow pending fade/seek callbacks to fire.
    assert.equal(await root.locator('#play-label').textContent(), 'play');
    assert.equal(Number(await root.locator('#seek').inputValue()), 16);
    for (const direction of ['Left', 'Right']) {
      const expected = direction === 'Left' ? [13, 1.25, 1, 1] : [1.25, 13, 16, 16];
      for (const boundary of expected) {
        await page.keyboard.press('Shift+Arrow' + direction);
        assert.equal(Number(await root.locator('#seek').inputValue()), boundary);
      }
    }

    // Only the checkpoint is visible in the first half-second at 32×.
    await seek(0);
    await page.keyboard.press('c');
    for (let i = 0; i < 5; i++) await root.locator('#wave-zoom-in').click();
    await root.locator('#seek').focus();
    await page.keyboard.press('Tab');
    const focused = selector => page.evaluate(s => el(s).getRootNode().activeElement === el(s), selector);
    assert.ok(await focused('.checkpoint .marker-body'));
    await page.keyboard.press('PageUp');
    await page.keyboard.press('ArrowRight');
    assert.ok(await focused('.checkpoint .marker-body'));
    assert.equal(await root.locator('.mark-row.checkpoint [data-time=start]').inputValue(), '0:01.100');
    assert.equal(await root.locator('#media').evaluate(media => media.currentTime), 0);
    assert.ok(await root.locator('.checkpoint .marker-body').isVisible());
    // Test both ends independently. Recenter between edits so the handle
    // starts in view and a one-second nudge takes it beyond the viewport.
    for (const [part, time, step, arrow, stamp] of [
      ['start', 1, 'PageDown', 'ArrowRight', '0:00.100'],
      ['end', 1.25, 'PageUp', 'ArrowLeft', '0:02.150'],
    ]) {
      await root.locator('#wave-zoom-fit').click();
      await seek(time);
      for (let i = 0; i < 5; i++) await root.locator('#wave-zoom-in').click();
      const handle = '.marker-lane:first-child .range-handle.' + part;
      await root.locator('#seek').focus();
      await page.keyboard.press('Tab');
      assert.ok(await focused('.marker-lane:first-child .marker-body'));
      await page.keyboard.press('Tab');
      assert.ok(await focused(handle));
      await page.keyboard.press(step);
      await page.keyboard.press(arrow);
      assert.ok(await focused(handle));
      assert.equal((await times())[part === 'start' ? 0 : 1], stamp);
      assert.equal(await root.locator('#media').evaluate(media => media.currentTime), time);
    }
    console.log(engine.name(), 'paused EOF, adjacent boundaries and zoomed keyboard editing passed');
  } finally { await browser.close(); }
}
