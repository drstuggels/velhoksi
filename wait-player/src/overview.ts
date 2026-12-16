import { clamp } from './marks';
import { maxWaveZoom, visiblePeaks, type WaveView } from './waveform';

export function bindOverview(root: ShadowRoot, current: () => WaveView, change: (view: WaveView) => void) {
  const overview = root.getElementById('overview')!;
  const view = root.getElementById('overview-view')!;
  const head = root.getElementById('overview-head')!;
  const canvas = root.getElementById('overview-wave') as HTMLCanvasElement;
  let drag: { pointer: number; left: number; width: number; start: number; end: number; anchor: number; edge?: string } | null = null;
  function move(event: PointerEvent) {
    if (!drag || drag.pointer !== event.pointerId) return;
    const { left, width, end, start, edge, anchor } = drag;
    const x = (event.clientX - left) / width;
    if (edge === 'start') {
      const next = clamp(start + x - anchor, 0, end - 1 / maxWaveZoom);
      change({ start: next, zoom: 1 / (end - next) });
    } else if (edge === 'end') {
      change({ start, zoom: 1 / (clamp(end + x - anchor, start + 1 / maxWaveZoom, 1) - start) });
    } else change({ start: start + x - anchor, zoom: 1 / (end - start) });
  }
  overview.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    const { left, width } = overview.getBoundingClientRect();
    const { start, zoom } = current(), end = start + 1 / zoom;
    const x = (event.clientX - left) / width;
    const edge = (event.target as HTMLElement).dataset.edge;
    const inside = x >= start && x <= end;
    drag = { pointer: event.pointerId, left, width, start, end, edge, anchor: edge || inside ? x : (start + end) / 2 };
    overview.setPointerCapture(event.pointerId);
    if (!edge && !inside) move(event);
  });
  overview.addEventListener('pointermove', move);
  overview.addEventListener('lostpointercapture', () => { drag = null; });
  let last: number[] | undefined, color = '';
  return {
    render() {
      const { zoom, start } = current();
      view.style.left = start * 100 + '%';
      view.style.width = 100 / zoom + '%';
    },
    position(fraction: number) { head.style.left = fraction * 100 + '%'; },
    draw(peaks: number[], ink: string) {
      const width = canvas.clientWidth;
      if (!width || (last === peaks && width * 2 === canvas.width && color === ink)) return;
      last = peaks; color = ink;
      canvas.width = width * 2; canvas.height = 80;
      const ctx = canvas.getContext('2d');
      if (!ctx || !peaks.length) return;
      ctx.fillStyle = ink;
      visiblePeaks(peaks, { start: 0, zoom: 1 }, Math.floor(width / 2)).forEach((peak, i) => {
        const half = Math.max(1, peak * 35);
        ctx.fillRect(i * 4, 40 - half, 2, 2 * half);
      });
    },
  };
}
