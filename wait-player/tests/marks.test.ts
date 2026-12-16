import test from 'node:test';
import assert from 'node:assert/strict';
import { loopBoundary, moveMark, parseTime, time, type Mark } from '../src/marks.ts';
const range: Mark = { id: 'r', kind: 'range', name: 'phrase', start: 3, end: 7 };

test('loop navigation uses containing ranges and adjacent boundaries in timeline order', () => {
  const later = { ...range, id: 'later', start: 10, end: 14 };
  const checkpoint: Mark = { ...range, id: 'point', kind: 'checkpoint', start: 9, end: 9 };
  const marks = [later, checkpoint, range];
  assert.equal(loopBoundary(marks, 5, -1, null, null), 3);
  assert.equal(loopBoundary(marks, 5, 1, null, null), 7);
  const edges = [3, 7, 10, 14];
  for (const [i, position] of edges.entries()) {
    assert.equal(loopBoundary(marks, position, -1, null, null), edges[i - 1] ?? null);
    assert.equal(loopBoundary(marks, position, 1, null, null), edges[i + 1] ?? null);
  }
  assert.equal(loopBoundary(marks, 8, -1, null, null), 7);
  assert.equal(loopBoundary(marks, 8, 1, null, null), 10);
  assert.equal(loopBoundary(marks, 0, -1, null, null), null);
  assert.equal(loopBoundary(marks, 0, 1, null, null), 3);
  assert.equal(loopBoundary(marks, 16, -1, null, null), 14);
  assert.equal(loopBoundary(marks, 16, 1, null, null), null);
  assert.equal(loopBoundary([checkpoint], 8, 1, null, null), null);
});
test('a shared edge or a rounded seek cannot trap navigation on the same boundary', () => {
  const next = { ...range, id: 'next', start: range.end, end: 9 };
  for (const position of [6.99999, 7, 7.00001]) {
    assert.equal(loopBoundary([range, next], position, 1, range.id, range.id), 9);
    assert.equal(loopBoundary([range, next], position, -1, next.id, next.id), 3);
  }
  assert.equal(loopBoundary([range], 6.999, 1, null, null), 7);
});

test('overlapping ranges prefer the enabled loop, selected range, then smallest range', () => {
  const inner = { ...range, id: 'inner', start: 4, end: 6 };
  const marks = [range, inner];
  assert.equal(loopBoundary(marks, 5, -1, range.id, inner.id), 3);
  assert.equal(loopBoundary(marks, 5, 1, range.id, inner.id), 7);
  assert.equal(loopBoundary(marks, 5, 1, null, range.id), 7);
  assert.equal(loopBoundary(marks, 5, 1, null, null), 6);
  assert.equal(loopBoundary(marks, 8, -1, inner.id, inner.id), 7, 'a range behind the playhead is no longer current');
});

test('moving a range at either boundary preserves its length', () => {
  assert.deepEqual(moveMark(range, 'move', -99, 16), { ...range, start: 0, end: 4 });
  assert.deepEqual(moveMark(range, 'move', 99, 16), { ...range, start: 12, end: 16 });
  assert.equal(range.start, 3, 'the drag origin stays unchanged');
});
test('range endpoints cannot cross or leave the file', () => {
  assert.equal(moveMark(range, 'start', 99, 16).start, 6.9);
  assert.equal(moveMark(range, 'end', -99, 16).end, 3.1);
  assert.equal(moveMark(range, 'end', 99, 16).end, 16);
});
test('checkpoint positions are clamped and have no span', () => {
  const point: Mark = { ...range, kind: 'checkpoint', end: 3 };
  assert.deepEqual(moveMark(point, 'move', -10, 16), { ...point, start: 0, end: 0 });
  assert.deepEqual(moveMark(point, 'move', 99, 16), { ...point, start: 16, end: 16 });
});
test('subsecond recordings have valid range boundaries', () => {
  const tiny: Mark = { ...range, start: 0, end: .05 };
  assert.deepEqual(moveMark(tiny, 'start', 100, .05), tiny);
  assert.deepEqual(moveMark(tiny, 'end', -100, .05), tiny);
});
test('time editing supports precise seconds and hour-long recordings', () => {
  assert.equal(parseTime('1:02:03.125'), 3723.125);
  assert.equal(parseTime('83.5'), 83.5);
  for (const value of ['', '-1', '0:99', 'NaN', '1:2:3:4']) assert.equal(parseTime(value), null);
  assert.equal(parseTime(time(3723.125, true)), 3723.125);
});
