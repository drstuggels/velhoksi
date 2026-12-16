import { WorkspaceStorage, type Workspace } from './storage';
import type { FrameStepper } from './frame-step';
import styles from './style.css?inline';
import markup from './player.html?raw';
import { Transport } from './transport';
import { correction, sampleTrack } from './tuning';
import { bindOverview } from './overview';
import { VideoView } from './video-view';
import type { VideoViewState } from './video-geometry';
import { clamp, loopBoundary, time } from './marks';
import { MarkerEditor, type MarkerState } from './markers';
import { createImporter } from './import-view';
import { clearPendingImport, type Provenance } from './import-client';
import { constrainWave, maxWaveZoom, visiblePeaks, waveWindow, zoomWave, type WaveView } from './waveform';

export async function clearSavedWait() {
  await clearPendingImport();
  if (globalThis.indexedDB) await new WorkspaceStorage().clear();
}

export function createWait(host: HTMLElement, options: { onExit: () => void; volume: () => number; onVolume: (volume: number) => void }) {
const root = host.attachShadow({ mode: 'open' });
root.innerHTML = `<style>${styles}</style>${markup}`;
const scope = root.querySelector<HTMLDivElement>('.wait-body')!;
let enabled = false, starting = false, playbackRequest = 0, refreshOnResume = false;
const $ = <T extends HTMLElement>(id: string) => root.getElementById(id) as T;
const media = $<HTMLVideoElement>('media'), fileInput = $<HTMLInputElement>('file-input');
const seek = $<HTMLInputElement>('seek'), speed = $<HTMLInputElement>('speed'), speedNumber = $<HTMLInputElement>('speed-number'), volume = $<HTMLInputElement>('volume');
const canvas = $<HTMLCanvasElement>('wave-canvas');
type Session = MarkerState & { view: VideoViewState; waveform?: WaveView; id: string; file: File; playbackFile: File; url: string; position: number; speed: number; pitchLocked: boolean; transpose: number; cents: number; volume: number; muted: boolean; peaks: number[]; decoded: boolean; provenance?: Provenance; importId?: string };
const sessions: Session[] = [];
const storage = new WorkspaceStorage();
let restoring = true, storageUnavailable = false, storageFailed = false, saveTimer = 0, saveRevision = 0;
let stepper: FrameStepper | null = null, nudgeQueue = Promise.resolve(), nudgeRevision = 0;
function workspaceSnapshot(): Workspace {
  return { active: active?.id ?? null, tabs: sessions.map(({ url, peaks, decoded, ...tab }) => tab) };
}
function scheduleSave(delay = 250) {
  if (restoring || storageUnavailable || storageFailed || saveTimer) return;
  $('storage-status').textContent = sessions.length ? 'saving locally' : '';
  saveTimer = window.setTimeout(() => { saveTimer = 0; void flushSave(); }, delay);
}
async function flushSave() {
  clearTimeout(saveTimer); saveTimer = 0;
  if (restoring || storageUnavailable) return;
  const revision = ++saveRevision;
  $('storage-status').textContent = sessions.length ? 'saving locally' : '';
  try {
    await storage.save(workspaceSnapshot());
    if (revision !== saveRevision) return;
    storageFailed = false; $('storage-status').textContent = sessions.length ? (saveTimer ? 'saving locally' : 'saved locally') : '';
  } catch (error) {
    if (revision !== saveRevision) return;
    storageFailed = true;
    $('storage-status').textContent = error instanceof DOMException && error.name === 'QuotaExceededError'
      ? 'not saved · browser storage full' : 'not saved · browser storage unavailable';
  }
}

let active: Session | null = null, generation = 0, ready = false, frame = 0, dragging = 0;
let workspaceRevision = 0, importFocus: string | null | undefined;
const importer = createImporter(root, async (file, provenance, importId, signal) => {
  const revision = workspaceRevision;
  await restored;
  signal.throwIfAborted();
  if (revision !== workspaceRevision || sessions.some(s => s.importId === importId)) return;
  const focus = enabled && !starting && transport.paused && !document.hidden && active?.id === importFocus;
  addFiles([file], { provenance, importId, focus });
  await flushSave();
}, () => { importFocus = active?.id; });
let peaks: number[] = [], decodeContext: AudioContext | null = null, conversion: AbortController | null = null;
// A pointer click leaves focus behind. Only Tab should hand the transport's
// horizontal arrows to sliders, marker editing or video panning.
let tabFocus = false;
const keyboardFocus = () => tabFocus;
const videoView = new VideoView(root, media, () => void togglePlay(), () => scheduleSave(), keyboardFocus);
const markers = new MarkerEditor($('marker-lanes'), $('marks-list'), syncRange, seekTo, message, keyboardFocus, waveBounds, revealWaveTime);
let analysis: Worker | undefined, detected: number | null = null, pitchUnavailable = false;
const transport = new Transport(media, () => ready ? markers.activeRange() : undefined, () => {
  syncTransport(); updatePosition();
}, () => {
  pitchUnavailable = true;
  updatePitch();
});
const overview = bindOverview(root, waveState, setWaveView);
const transpose = $<HTMLInputElement>('transpose'), cents = $<HTMLInputElement>('cents');
function updatePitch() {
  const steps = active?.transpose ?? 0, fine = active?.cents ?? 0;
  if (root.activeElement !== transpose) transpose.value = String(steps);
  if (root.activeElement !== cents) cents.value = String(fine);
  for (const field of [transpose, cents]) {
    const value = Number(field.value);
    for (const direction of [-1, 1]) {
      $<HTMLButtonElement>(field.id + (direction < 0 ? '-down' : '-up')).disabled =
        !ready || pitchUnavailable || (direction < 0 ? value <= Number(field.min) : value >= Number(field.max));
    }
    field.disabled = !ready || pitchUnavailable;
  }
  $<HTMLButtonElement>('pitch-reset').disabled = !ready || (!steps && !fine);
  const snap = correction(detected);
  $('snap').hidden = snap === null || (fine === snap && media.preservesPitch);
  $('snap').textContent = 'snap to 440 Hz';
  if (detected !== null) {
    const hz = (440 * 2 ** (detected / 1200)).toFixed(1);
    $('tuning').textContent = snap === null ? 'source ≈ ' + hz + ' Hz' :
      fine === snap && media.preservesPitch ? 'tuned to 440 Hz' :
      '≈ ' + hz + ' Hz · ' + (snap > 0 ? '+' : '') + snap + '¢';
  }
  if (pitchUnavailable) {
    $('snap').hidden = true;
    $('tuning').textContent = 'pitch shifting unavailable in this browser';
  }
  transport.settings(steps, fine);
}
function setPitch(steps: number, fine: number) {
  if (!active || !ready) return;
  active.transpose = clamp(Math.round(steps || 0), -12, 12);
  active.cents = clamp(Math.round(fine || 0), -100, 100);
  transpose.value = String(active.transpose); cents.value = String(active.cents);
  updatePitch(); scheduleSave();
}
function analyze(buffer: AudioBuffer, token: number) {
  $('tuning').textContent = 'checking tuning…';
  const worker = analysis = new Worker(new URL('./tuning-worker.ts', import.meta.url), { type: 'module' });
  const done = (offset: number | null) => {
    worker.terminate();
    if (token !== generation) return;
    analysis = undefined; detected = offset;
    $('tuning').textContent = offset === null ? 'no clear tuning' : '';
    updatePitch();
  };
  worker.onmessage = event => done(event.data);
  worker.onerror = () => done(null);
  const sample = sampleTrack(buffer.getChannelData(0), buffer.sampleRate);
  if (buffer.numberOfChannels > 1) {
    const right = sampleTrack(buffer.getChannelData(1), buffer.sampleRate).samples;
    for (let i = 0; i < right.length; i++) sample.samples[i] = (sample.samples[i] + right[i]) / 2;
  }
  worker.postMessage(sample, [sample.samples.buffer]);
}
function save(key: string, value: string) { try { localStorage.setItem(`wait:${key}`, value); } catch {} }
function read(key: string) { try { return localStorage.getItem(`wait:${key}`); } catch { return null; } }
function message(text = '') { $('message').textContent = text; }
function syncTransport() {
  const playing = !transport.paused;
  $('play-label').textContent = playing ? 'pause' : 'play'; $('play-icon').textContent = playing ? 'Ⅱ' : '▶'; $('play').setAttribute('aria-label', playing ? 'pause' : 'play');
}
function setReady(value: boolean) {
  ready = value;
  if (!value) refreshOnResume = false;
  for (const id of ['play', 'back', 'forward', 'add-checkpoint', 'add-range', 'seek']) $<HTMLButtonElement>(id).disabled = !value;
  for (const id of ['frame-back', 'frame-forward']) $<HTMLButtonElement>(id).disabled = !value || !media.videoWidth;
  syncLoopNavigation();
  updatePitch(); renderWaveView();
}
function setPitchLocked(locked: boolean) {
  media.preservesPitch = locked;
  const legacy = media as HTMLVideoElement & { webkitPreservesPitch?: boolean; mozPreservesPitch?: boolean };
  if ('webkitPreservesPitch' in media) legacy.webkitPreservesPitch = locked;
  if ('mozPreservesPitch' in media) legacy.mozPreservesPitch = locked;
  const toggle = $('pitch-lock');
  toggle.setAttribute('aria-pressed', String(locked));
  toggle.textContent = locked ? 'pitch locked' : 'pitch follows speed';
  toggle.title = locked ? 'Keep the original pitch when changing speed' : 'Slowing down lowers pitch; speeding up raises it';
  if (active) active.pitchLocked = locked;
  updatePitch(); save('pitchLocked', String(locked)); scheduleSave();
}
function setSpeed(value: number) {
  const percent = Math.round(clamp(Number.isFinite(value) ? value : 100, 25, 200));
  speed.value = speedNumber.value = String(percent);
  media.defaultPlaybackRate = media.playbackRate = percent / 100;
  setPitchLocked(active?.pitchLocked ?? media.preservesPitch);
  if (active) active.speed = percent;
  root.querySelectorAll<HTMLButtonElement>('[data-speed]').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.speed) === percent)));
  save('speed', String(percent)); scheduleSave();
}
function syncRange() {
  scheduleSave();
  if (!markers.isDragging) transport.syncRange();
  const range = markers.activeRange(), region = $('loop-region');
  region.hidden = !range || !active?.duration;
  if (range && active?.duration) {
    const view = waveBounds(), span = view.end - view.start;
    region.style.left = `${(range.start - view.start) / span * 100}%`; region.style.width = `${(range.end - range.start) / span * 100}%`;
  }
  syncLoopNavigation();
}
function waveState() { return constrainWave(active?.waveform); }
function waveBounds() { return waveWindow(active?.duration ?? 0, waveState()); }
function renderWaveView() {
  const view = waveState(), bounds = waveBounds(), span = bounds.end - bounds.start;
  $('wave-zoom-value').textContent = `${Math.round(view.zoom * 10) / 10}×`;
  $<HTMLButtonElement>('wave-zoom-in').disabled = !ready || view.zoom >= maxWaveZoom;
  for (const id of ['wave-zoom-out', 'wave-zoom-fit', 'wave-pan']) $<HTMLButtonElement>(id).disabled = !ready || view.zoom <= 1;
  $<HTMLButtonElement>('wave-earlier').disabled = !ready || view.start <= 0;
  $<HTMLButtonElement>('wave-later').disabled = !ready || view.start >= 1 - 1 / view.zoom;
  const pan = $<HTMLInputElement>('wave-pan');
  pan.max = String(Math.max(0, (active?.duration ?? 0) - span)); pan.step = String(Math.max(.001, span / 100)); pan.value = String(bounds.start);
  pan.setAttribute('aria-valuetext', `${time(bounds.start, true)} to ${time(bounds.end, true)}`);
  overview.render();
  $('wave-window').hidden = !ready || view.zoom <= 1;
  $('wave-start').textContent = time(bounds.start, true); $('wave-end').textContent = time(bounds.end, true);
  seek.min = String(bounds.start); seek.max = String(bounds.end);
  markers.refreshViewport(); syncRange(); drawWave(); paintPosition();
}
function setWaveView(view: WaveView) {
  if (!ready || !active || markers.isDragging) return;
  active.waveform = constrainWave(view); renderWaveView(); scheduleSave();
}
function zoomWaveform(zoom: number, anchor?: number) {
  const bounds = waveBounds(), span = bounds.end - bounds.start;
  const playhead = span ? (transport.time - bounds.start) / span : .5;
  setWaveView(zoomWave(waveState(), zoom, anchor ?? (playhead >= 0 && playhead <= 1 ? playhead : .5)));
}
function panWaveform(fraction: number) { const view = waveState(); setWaveView({ ...view, start: view.start + fraction / view.zoom }); }
function revealWaveTime(seconds: number) {
  if (!ready || !active) return;
  const bounds = waveBounds();
  if (seconds < bounds.start || seconds > bounds.end) setWaveView({ ...waveState(), start: seconds / active.duration - .5 / waveState().zoom });
}
function loopTarget(direction: -1 | 1) {
  return ready && active ? loopBoundary(active.marks, transport.time, direction, active.loop, active.selected) : null;
}
function syncLoopNavigation() {
  $<HTMLButtonElement>('loop-back').disabled = loopTarget(-1) === null;
  $<HTMLButtonElement>('loop-forward').disabled = loopTarget(1) === null;
}
function jumpLoop(direction: -1 | 1) {
  const target = loopTarget(direction);
  if (target !== null) seekTo(target);
}
function updatePosition() {
  if (!ready || !active) return;
  transport.tick();
  active.position = transport.time; scheduleSave(1000); paintPosition();
  syncLoopNavigation();
}
function paintPosition() {
  if (!ready || !active) return;
  seek.value = String(transport.time);
  seek.setAttribute('aria-valuetext', `${time(Number(seek.value), waveState().zoom > 1)} of ${time(media.duration)}`);
  const bounds = waveBounds(), fraction = (transport.time - bounds.start) / (bounds.end - bounds.start);
  $('current').textContent = time(transport.time, transport.paused && !!media.videoWidth);
  overview.position(transport.time / active.duration);
  $('playhead').hidden = fraction < 0 || fraction > 1; $('playhead').style.left = `${clamp(fraction * 100, 0, 100)}%`;
}
function tick() { updatePosition(); if (!transport.paused) frame = requestAnimationFrame(tick); }
function seekTo(seconds: number, nudging = false) {
  if (!nudging) ++nudgeRevision;
  if (!ready || !active) return;
  const range = markers.activeRange();
  // Seeking outside a loop is an intentional way to leave it.
  const leave = range && (seconds < range.start || seconds > range.end);
  if (leave) { active.loop = null; markers.render(); }
  transport.seek(clamp(seconds, 0, media.duration));
  if (leave) syncRange();
  refreshOnResume = false; revealWaveTime(transport.time); updatePosition(); void flushSave();
}
async function togglePlay() {
  ++nudgeRevision;
  if (!ready || !enabled) return;
  if (starting || !transport.paused) { pausePlayback(); return; }
  starting = true;
  const token = generation, request = ++playbackRequest;
  try {
    await transport.prepare();
    if (token !== generation || request !== playbackRequest || !ready || !enabled) return;
    const range = markers.activeRange();
    const restart = media.ended || transport.time >= media.duration || (range && (transport.time < range.start || transport.time >= range.end));
    // A precise seek discards retained decoder audio before resuming from a pause.
    // Read the live position here so a seek during device preparation still wins.
    if (restart || refreshOnResume) {
      transport.seek(restart ? range?.start ?? 0 : transport.time);
      refreshOnResume = false;
    }
    const valid = () => token === generation && request === playbackRequest && ready && enabled;
    message();
    await transport.play(transport.time, valid);
    if (valid()) onPlay();
  } catch {
    if (request === playbackRequest) { pausePlayback(); message('could not play this file; try another format'); }
  } finally { if (request === playbackRequest) starting = false; }
}
function onPlay() {
  syncTransport(); cancelAnimationFrame(frame); tick();
}
function pausePlayback() {
  ++playbackRequest; starting = false;
  transport.pause(); cancelAnimationFrame(frame); syncTransport(); updatePosition();
}
function nudgeFrame(direction: -1 | 1) {
  if (!ready || !active || !media.videoWidth || !enabled) return;
  pausePlayback();
  const token = generation, revision = nudgeRevision, session = active;
  nudgeQueue = nudgeQueue.then(async () => {
    if (token !== generation || revision !== nudgeRevision || !enabled) return;
    if (!stepper) {
      const { FrameStepper } = await import('./frame-step');
      if (token !== generation || revision !== nudgeRevision || !enabled) return;
      stepper = new FrameStepper(session.playbackFile);
    }
    const target = await stepper.step(transport.time, direction);
    if (token !== generation || revision !== nudgeRevision || !enabled) return;
    seekTo(target, true); $('current').textContent = time(transport.time, true);
  }).catch(() => {
    if (token === generation && revision === nudgeRevision) message('frame stepping is unavailable for this file');
  });
}
function setSidebar(open: boolean) {
  $('app-layout').classList.toggle('sidebar-collapsed', !open);
  $('sidebar-toggle').setAttribute('aria-expanded', String(open));
  $('sidebar-backdrop').hidden = !open;
  save('sidebar', String(open));
}
function renderTabs() {
  const list = $('file-tabs'); list.replaceChildren();
  $('file-count').textContent = String(sessions.length); $('no-files').hidden = !!sessions.length;
  for (const [index, session] of sessions.entries()) {
    const row = document.createElement('div'); row.className = `file-tab${active === session ? ' active' : ''}`;
    const button = document.createElement('button'); button.type = 'button'; button.role = 'tab'; button.id = `tab-${session.id}`;
    button.setAttribute('aria-selected', String(active === session)); button.setAttribute('aria-controls', 'workspace'); button.setAttribute('aria-label', session.file.name); button.title = session.file.name;
    button.tabIndex = active === session ? 0 : -1;
    const number = document.createElement('span'); number.className = 'tab-number'; number.textContent = String(index + 1);
    const name = document.createElement('span'); name.className = 'tab-name'; name.textContent = session.file.name; button.append(number, name);
    button.addEventListener('click', () => { activate(session); if (innerWidth <= 760) setSidebar(false); });
    button.addEventListener('keydown', e => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const offset = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
      if (offset || e.key === 'Home' || e.key === 'End') {
        e.preventDefault(); const target = sessions[e.key === 'Home' ? 0 : e.key === 'End' ? sessions.length - 1 : (index + offset + sessions.length) % sessions.length];
        activate(target); $(`tab-${target.id}`).focus();
      } else if (e.key === 'Delete') {
        e.preventDefault();
        if (e.repeat) return;
        closeSession(session);
        if (active) $(`tab-${active.id}`).focus(); else $('add-files').focus();
      }
    });
    const close = document.createElement('button'); close.textContent = '×'; close.className = 'close-tab'; close.setAttribute('aria-label', `close ${session.file.name}`); close.addEventListener('click', () => closeSession(session));
    row.append(button, close); list.append(row);
  }
  if (active) $('workspace').setAttribute('aria-labelledby', `tab-${active.id}`); else $('workspace').removeAttribute('aria-labelledby');
}
function closeSession(session: Session) {
  const index = sessions.indexOf(session); sessions.splice(index, 1);
  if (active === session) activate(sessions[Math.min(index, sessions.length - 1)] ?? null);
  URL.revokeObjectURL(session.url); renderTabs(); void flushSave();
}
function addFiles(files: File[], imported?: { provenance: Provenance; importId: string; focus: boolean }) {
  const added: Session[] = [];
  let rejected = 0;
  for (const file of files) {
    if (!file.size || (!/^(audio|video)\//.test(file.type) && !/\.(mp3|mp4|m4a|m4v|wav|wave|ogg|ogv|oga|opus|webm|flac|aac|mov|mkv|avi|aif|aiff|wma|wmv|mpeg|mpg|3gp|ts)$/i.test(file.name))) { rejected++; continue; }
    const session: Session = { view: { zoom: 1, x: 0, y: 0 }, id: crypto.randomUUID(), file, playbackFile: file, url: URL.createObjectURL(file), position: 0, speed: Number(speed.value), pitchLocked: media.preservesPitch, transpose: 0, cents: 0, volume: media.volume, muted: media.muted, duration: 0, marks: [], selected: null, loop: null, peaks: [], decoded: false };
    if (imported) { session.provenance = imported.provenance; session.importId = imported.importId; }
    sessions.push(session); added.push(session);
  }
  if (added.length) { if (!imported || imported.focus) activate(added[0]); else renderTabs(); if (innerWidth > 760 && enabled) setSidebar(true); void flushSave(); }
  if (rejected) message(`${rejected} empty or unsupported ${rejected === 1 ? 'file' : 'files'} skipped`);
}
function activate(session: Session | null) {
  if (active === session) return;
  ++nudgeRevision; stepper?.dispose(); stepper = null; nudgeQueue = Promise.resolve();
  if (active && ready) { active.position = transport.time; active.volume = media.volume; active.muted = media.muted; }
  ++playbackRequest; starting = false; transport.pause(); transport.setRecording();
  analysis?.terminate(); analysis = undefined; detected = null; $('tuning').textContent = '';
  setReady(false); videoView.bind(null); ++generation;
  conversion?.abort(); conversion = null; $('cancel-conversion').hidden = true;
  media.onloadedmetadata = null; media.onerror = null; media.pause(); cancelAnimationFrame(frame);
  if (decodeContext && decodeContext.state !== 'closed') void decodeContext.close().catch(() => {});
  decodeContext = null;
  active = session; const token = generation;
  media.removeAttribute('src'); media.load(); syncTransport();
  peaks = session?.peaks ?? []; markers.bind(null); renderWaveView();
  media.hidden = true; $('audio-face').hidden = true; $('fullscreen').hidden = true; $('drop-target').hidden = !!session;
  $('filename').textContent = session?.file.name ?? 'no file loaded'; $('filetype').textContent = session?.file.name.split('.').pop()?.toLowerCase() ?? 'audio / video';
  const sourceInfo = $('source-info'); sourceInfo.replaceChildren(); sourceInfo.hidden = !session?.provenance;
  if (session?.provenance) {
    const source = session.provenance;
    for (const [label, url] of [['original link', source.inputUrl], ['recording source ↗', source.sourceUrl]]) {
      if (!/^https?:\/\//.test(url)) continue;
      const link = document.createElement('a'); link.textContent = label; link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'; sourceInfo.append(link);
    }
  }
  $('current').textContent = $('duration').textContent = '0:00'; seek.value = '0'; $('playhead').style.left = '0%'; $('wave-status').textContent = '';
  message(session ? 'opening file' : ''); renderTabs(); scheduleSave();
  if (!session) return;
  $('audio-name').textContent = session.file.name.replace(/\.[^.]+$/, '');
  setSpeed(session.speed); media.volume = options.volume(); media.muted = session.muted; transport.setVolume(options.volume()); volume.value = String(session.muted ? 0 : session.volume);
  let attemptedConversion = session.playbackFile !== session.file;
  media.onloadedmetadata = () => {
    if (token !== generation) return;
    if (!Number.isFinite(media.duration) || media.duration <= 0) { message('this file has no seekable duration'); return; }
    session.duration = media.duration; setReady(true); syncTransport();
    media.hidden = !media.videoWidth; $('audio-face').hidden = !!media.videoWidth; $('fullscreen').hidden = !media.videoWidth; videoView.bind(media.videoWidth ? session.view : null);
    $('duration').textContent = time(media.duration); media.currentTime = clamp(session.position, 0, media.duration);
    setSpeed(session.speed); markers.bind(session); renderWaveView(); updatePosition(); message();
    void decodeWave(session.playbackFile, token);
  };
  media.onerror = async () => {
    if (token !== generation) return;
    transport.pause(); transport.setRecording(); setReady(false); videoView.bind(null); media.hidden = true; $('audio-face').hidden = true; $('fullscreen').hidden = true;
    if (attemptedConversion) { $('drop-target').hidden = false; message('this browser cannot play the converted file'); return; }
    attemptedConversion = true;
    const controller = new AbortController(); conversion = controller; $('cancel-conversion').hidden = false;
    try {
      message('loading converter'); const { convertMedia } = await import('./convert'); controller.signal.throwIfAborted();
      const blob = await convertMedia(session.file, text => { if (token === generation) message(text); }, controller.signal);
      if (token !== generation || controller.signal.aborted) return;
      URL.revokeObjectURL(session.url); session.url = URL.createObjectURL(blob); session.playbackFile = new File([blob], session.file.name + '.mp4', { type: blob.type });
      media.src = session.url; media.load(); message('opening converted file'); void flushSave();
    } catch (error) {
      if (token !== generation || controller.signal.aborted) return;
      $('drop-target').hidden = false; message(error instanceof Error ? error.message : 'could not convert this file; try MP4 or MP3');
    } finally { if (token === generation) { conversion = null; $('cancel-conversion').hidden = true; } }
  };
  media.src = session.url; media.load();
}
function drawWave() {
  overview.draw(peaks, getComputedStyle(host).getPropertyValue('--text'));
  const rect = canvas.getBoundingClientRect();
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = rect.width * scale; canvas.height = rect.height * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx || !peaks.length) return;
  ctx.scale(scale, scale);
  ctx.fillStyle = getComputedStyle(host).getPropertyValue('--muted');
  const count = Math.floor(rect.width / 4);
  const visible = visiblePeaks(peaks, waveState(), count);
  for (let i = 0; i < count; i++) {
    const peak = visible[i];
    const height = Math.max(2, peak * (rect.height - 8));
    ctx.fillRect(i * 4, (rect.height - height) / 2, 2, height);
  }
}
async function decodeWave(file: File, token: number) {
  // Playback never depends on decoding a whole file into memory.
  // Bound visualization memory for long recordings / large video files.
  if (file.size > 64 * 1024 * 1024 || media.duration > 15 * 60) {
    transport.setRecording(undefined, file);
    return;
  }
  $('wave-status').textContent = 'reading waveform';
  let context: AudioContext | null = null;
  try {
    context = new AudioContext(); decodeContext = context;
    const buffer = await context.decodeAudioData(await file.arrayBuffer());
    if (token !== generation) return;
    if (Math.abs(buffer.duration - media.duration) < .25) transport.setRecording(buffer);
    else transport.setRecording(undefined, file);
    const channel = buffer.getChannelData(0);
    if (typeof Worker !== 'undefined') {
      try { analyze(buffer, token); }
      catch { $('tuning').textContent = 'tuning unavailable'; }
    }
    if (active?.decoded) return;
    const bins = Math.min(32000, channel.length);
    peaks = Array.from({ length: bins }, (_, i) => {
      const start = Math.floor(i * channel.length / bins);
      const end = Math.floor((i + 1) * channel.length / bins);
      const step = Math.max(1, Math.floor((end - start) / 120));
      let peak = 0;
      for (let j = start; j < end; j += step) peak = Math.max(peak, Math.abs(channel[j]));
      return peak;
    });
    const max = peaks.reduce((max, peak) => Math.max(max, peak), .01);
    peaks = peaks.map(value => value / max);
    if (active) { active.peaks = peaks; active.decoded = true; }
    drawWave();
  } catch { if (token === generation) transport.setRecording(undefined, file); }
  finally {
    if (context && context.state !== 'closed') await context.close().catch(() => {});
    if (decodeContext === context) decodeContext = null;
    if (token === generation) $('wave-status').textContent = '';
  }
}
$('cancel-conversion').addEventListener('click', () => {
  ++generation; conversion?.abort(); conversion = null; media.onerror = null; media.onloadedmetadata = null;
  media.removeAttribute('src'); media.load(); $('cancel-conversion').hidden = true; $('drop-target').hidden = false; message('conversion cancelled');
});
fileInput.addEventListener('change', () => { addFiles(Array.from(fileInput.files ?? [])); fileInput.value = ''; });
for (const id of ['open-top', 'drop-files', 'open-empty-file', 'open-dialog-file']) $(id).addEventListener('click', () => {
  const dialog = $<HTMLDialogElement>('link-dialog');
  if (dialog.open) dialog.close();
  fileInput.click();
});
$('sidebar-toggle').addEventListener('click', () => setSidebar($('sidebar-toggle').getAttribute('aria-expanded') !== 'true'));
$('sidebar-backdrop').addEventListener('click', () => setSidebar(false));
$('play').addEventListener('click', () => void togglePlay());
media.addEventListener('play', onPlay);
media.addEventListener('pause', () => { if (transport.buffered) return; refreshOnResume = ready && !media.ended; syncTransport(); cancelAnimationFrame(frame); updatePosition(); scheduleSave(); });
media.addEventListener('timeupdate', updatePosition);

$('frame-back').addEventListener('click', () => nudgeFrame(-1)); $('frame-forward').addEventListener('click', () => nudgeFrame(1));
$('back').addEventListener('click', () => seekTo(transport.time - 5)); $('forward').addEventListener('click', () => seekTo(transport.time + 5));
$('loop-back').addEventListener('click', () => jumpLoop(-1)); $('loop-forward').addEventListener('click', () => jumpLoop(1));
seek.addEventListener('input', () => seekTo(Number(seek.value)));
$('wave-zoom-in').addEventListener('click', () => zoomWaveform(waveState().zoom * 2));
$('wave-zoom-out').addEventListener('click', () => zoomWaveform(waveState().zoom / 2));
$('wave-zoom-fit').addEventListener('click', () => setWaveView({ zoom: 1, start: 0 }));
$('wave-earlier').addEventListener('click', () => panWaveform(-.8));
$('wave-later').addEventListener('click', () => panWaveform(.8));
$('wave-pan').addEventListener('input', () => setWaveView({ ...waveState(), start: Number($<HTMLInputElement>('wave-pan').value) / (active?.duration || 1) }));
$('waveform').addEventListener('wheel', event => {
  if (!ready) return;
  const box = canvas.getBoundingClientRect();
  if (!box.width) return;
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault(); zoomWaveform(waveState().zoom * Math.exp(-event.deltaY * .008), (event.clientX - box.left) / box.width);
  } else if (waveState().zoom > 1 && (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY))) {
    event.preventDefault(); panWaveform((event.deltaX || event.deltaY) / box.width);
  }
}, { passive: false });
$('waveform').addEventListener('keydown', event => {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === '+' || event.key === '=') zoomWaveform(waveState().zoom * 2);
  else if (event.key === '-') zoomWaveform(waveState().zoom / 2);
  else if (event.key === '0') setWaveView({ zoom: 1, start: 0 });
  else return;
  event.preventDefault(); event.stopPropagation();
});
for (const field of [transpose, cents]) {
  const change = (delta: number) => {
    if (delta) field.value = String(Number(field.value) + delta);
    setPitch(Number(transpose.value), Number(cents.value));
  };
  $(field.id + '-down').addEventListener('click', () => change(-1));
  $(field.id + '-up').addEventListener('click', () => change(1));
  field.addEventListener('change', () => change(0));
  field.addEventListener('keydown', e => { if (e.key === 'Enter') field.blur(); });
}
$('pitch-reset').addEventListener('click', () => setPitch(0, 0));
$('snap').addEventListener('click', () => {
  const fine = correction(detected);
  if (fine === null) return;
  setPitchLocked(true); setPitch(active?.transpose ?? 0, fine);
});
$('pitch-lock').addEventListener('click', () => setPitchLocked(!media.preservesPitch));
speed.addEventListener('input', () => setSpeed(Number(speed.value))); speedNumber.addEventListener('change', () => setSpeed(Number(speedNumber.value)));
speedNumber.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) speedNumber.blur(); });
$('slower').addEventListener('click', () => setSpeed(Number(speed.value) - 5)); $('faster').addEventListener('click', () => setSpeed(Number(speed.value) + 5));
root.querySelectorAll<HTMLButtonElement>('[data-speed]').forEach(b => b.addEventListener('click', () => setSpeed(Number(b.dataset.speed))));
volume.addEventListener('input', () => { media.volume = Number(volume.value); media.muted = false; options.onVolume(Number(volume.value)); });
$('mute').addEventListener('click', () => { media.muted = !media.muted; });
media.addEventListener('volumechange', () => {
  transport.setVolume(options.volume());
  $('mute').textContent = media.muted || !media.volume ? 'muted' : 'volume'; $('mute').setAttribute('aria-label', media.muted ? 'unmute' : 'mute'); volume.value = String(media.muted ? 0 : options.volume());
  if (active) { active.volume = media.volume; active.muted = media.muted; scheduleSave(); }
});
$('add-checkpoint').addEventListener('click', () => markers.add('checkpoint', transport.time));
$('add-range').addEventListener('click', () => markers.add('range', transport.time));
for (const [open, dialogId, close] of [['shortcuts', 'keys-dialog', 'close-keys'], ['policy', 'policy-dialog', 'close-policy']]) {
  const dialog = $<HTMLDialogElement>(dialogId);
  $(open).addEventListener('click', () => dialog.showModal()); $(close).addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close(); } });
}
$('fullscreen').addEventListener('click', async () => { try { if (root.fullscreenElement) await document.exitFullscreen(); else await $('stage').requestFullscreen(); } catch { message('fullscreen is unavailable in this browser'); } });
document.addEventListener('pointerdown', () => { tabFocus = false; }, true);
function shortcut(event: KeyboardEvent) {
  if (event.key === 'Tab') tabFocus = true;
  if (!enabled || markers.isDragging || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
      root.querySelector('dialog[open]') || document.querySelector('dialog[open]')) return;
  const target = event.composedPath()[0] as HTMLElement;
  if (target.closest?.('input:not([type=range]), textarea, select, [contenteditable]:not([contenteditable=false])')) return;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    if (target.matches?.('input[type=range]') && (!scope.contains(target) || (tabFocus && !event.shiftKey))) return;
    event.preventDefault();
    const direction = event.key === 'ArrowLeft' ? -1 : 1;
    if (event.shiftKey) jumpLoop(direction);
    else seekTo(transport.time + direction * 5);
    return;
  }
  // Pointer clicks leave buttons focused in Chromium. Space is the transport
  // shortcut there, but a button reached with Tab keeps native activation.
  if (event.key === ' ' && tabFocus && target.closest?.('button,a')) return;
  if (event.repeat && !['[', ']', ',', '.'].includes(event.key)) {
    if (event.key === ' ') event.preventDefault();
    return;
  }
  if (event.shiftKey && event.key.toLowerCase() === 'o') {
    event.preventDefault(); importer.open(); return;
  }
  const actions: Record<string, () => void> = { ',': () => nudgeFrame(-1), '.': () => nudgeFrame(1), ' ': () => void togglePlay(), '[': () => setSpeed(Number(speed.value) - 5), ']': () => setSpeed(Number(speed.value) + 5), c: () => { if (ready) markers.add('checkpoint', transport.time); }, r: () => { if (ready) markers.add('range', transport.time); }, l: () => markers.toggleSelected(), o: () => fileInput.click(), m: () => { media.muted = !media.muted; } };
  const key = event.code === 'Space' ? ' ' : event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const action = actions[key]; if (action) { event.preventDefault(); action(); }
}
// Composed browser events reach the document even with focus outside the shadow
// root. Local, non-composed events are handled only inside the player.
scope.addEventListener('keydown', event => { if (!event.composed) shortcut(event); });
document.addEventListener('keydown', shortcut);
const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files');
document.addEventListener('dragenter', event => { if (!enabled) return; if (hasFiles(event)) { event.preventDefault(); dragging++; $('drag-overlay').hidden = false; } });
document.addEventListener('dragover', event => { if (!enabled) return; if (hasFiles(event) || event.dataTransfer?.types.includes('text/uri-list')) { event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'; } });
document.addEventListener('dragleave', event => { if (!enabled) return; if (hasFiles(event) && --dragging <= 0) { dragging = 0; $('drag-overlay').hidden = true; } });
document.addEventListener('drop', event => {
  if (!enabled) return; event.preventDefault(); dragging = 0; $('drag-overlay').hidden = true;
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length) addFiles(files);
  else {
    const link = event.dataTransfer?.getData('text/uri-list')?.split('\n').find(line => line && !line.startsWith('#')) || event.dataTransfer?.getData('text/plain');
    if (link && /^https?:\/\//.test(link.trim())) importer.open(link.trim());
  }
});
window.addEventListener('blur', () => { dragging = 0; $('drag-overlay').hidden = true; });
new ResizeObserver(drawWave).observe(canvas);
window.addEventListener('pagehide', () => { conversion?.abort(); pausePlayback(); void flushSave(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { pausePlayback(); void flushSave(); } });
$('exit-mode').addEventListener('click', options.onExit);
window.addEventListener('velhoksi:volume', () => { media.volume = options.volume(); transport.setVolume(options.volume()); });
new MutationObserver(drawWave).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
setPitchLocked(read('pitchLocked') !== 'false');
setSpeed(Number(read('speed') || 100));
media.volume = options.volume(); volume.value = String(media.volume);
setSidebar(innerWidth > 760 && read('sidebar') !== 'false'); renderTabs();
$('storage-status').textContent = 'restoring files';
const restored = storage.load().then(saved => {
  // Files dropped during restoration remain active; restored files are prepended.
  const tabs: Session[] = saved.tabs.map(tab => ({ ...tab, pitchLocked: tab.pitchLocked ?? true, transpose: tab.transpose ?? 0, cents: tab.cents ?? 0, url: URL.createObjectURL(tab.playbackFile), peaks: [], decoded: false }));
  sessions.unshift(...tabs);
  if (!active) activate(tabs.find(tab => tab.id === saved.active) ?? tabs[0] ?? null);
  else renderTabs();
}).catch(() => {
  storageUnavailable = true; $('storage-status').textContent = 'not saved · browser storage unavailable';
}).finally(() => { restoring = false; if (!storageUnavailable) void flushSave(); });

// Optional agent access uses the same actions and live per-file state as the UI.
type PlayerTool = { name: string; description: string; inputSchema: object; annotations: { readOnlyHint: boolean }; execute: (input: unknown) => unknown };
const context = (document as Document & { modelContext?: { registerTool: (tool: PlayerTool, options: { signal: AbortSignal }) => void | Promise<void> } }).modelContext;
const lifecycle = new AbortController();
function playerState() {
  return { storage: $('storage-status').textContent, ready, paused: transport.paused, speedPercent: Number(speed.value), pitchPreserved: media.preservesPitch, transpose: active?.transpose, cents: active?.cents, detectedCents: detected, loopAudio: { ...transport.fallback.status, buffered: transport.buffered }, currentTime: transport.time, duration: active?.duration ?? 0, activeTab: active?.id ?? null, tabs: sessions.map(s => ({ id: s.id, name: s.file.name, position: s.position, speed: s.speed, transpose: s.transpose, cents: s.cents, marks: s.marks, loop: s.loop, view: s.view })) };
}
if (context?.registerTool) {
  const tools: PlayerTool[] = [
    { name: 'get_player_state', description: 'Read open files, playback state, checkpoints and loop ranges.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true }, execute: playerState },
    { name: 'set_playback_speed', description: 'Set active file playback speed from 25 to 200 percent with pitch preserved.', inputSchema: { type: 'object', properties: { percent: { type: 'integer', minimum: 25, maximum: 200 } }, required: ['percent'], additionalProperties: false }, annotations: { readOnlyHint: false }, execute: input => {
      const percent = (input as { percent?: unknown } | null)?.percent;
      if (typeof percent !== 'number' || !Number.isInteger(percent) || percent < 25 || percent > 200) throw new Error('percent must be an integer from 25 to 200');
      setSpeed(percent); return playerState();
    } },
  ];
  for (const tool of tools) { try { void Promise.resolve(context.registerTool(tool, { signal: lifecycle.signal })).catch(() => {}); } catch {} }
}

return {
  activate() { enabled = true; media.volume = options.volume(); drawWave(); window.dispatchEvent(new Event('resize')); },
  deactivate() {
    importFocus = null;
    enabled = false; ++nudgeRevision; pausePlayback(); void flushSave();
    dragging = 0; $('drag-overlay').hidden = true;
    root.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach(dialog => dialog.close());
    if (root.fullscreenElement) void document.exitFullscreen().catch(() => {});
  },
  async resetSaved() {
    ++workspaceRevision; void importer.cancel();
    await restored; enabled = false; ++playbackRequest;
    activate(null);
    for (const session of sessions) URL.revokeObjectURL(session.url);
    sessions.length = 0; renderTabs(); clearTimeout(saveTimer); saveTimer = 0;
    if (globalThis.indexedDB) await storage.clear();
  },
  state: playerState,
  restored,
  saved: flushSave,
};
}
