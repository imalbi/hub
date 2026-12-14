import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { dayPosition, packPills } from './day-line-math.ts';

void test('day line clamps before six and positions the current local time', () => {
  assert.equal(dayPosition(new Date(2026, 10, 17, 5).getTime()), 0);
  assert.equal(dayPosition(new Date(2026, 10, 17, 10).getTime()), 4 / 18);
  assert.ok(
    Math.abs(
      dayPosition(new Date(2026, 10, 17, 19, 40).getTime()) -
        dayPosition(new Date(2026, 10, 17, 18, 40).getTime()) -
        1 / 18,
    ) < 1e-10,
  );
});

void test('packPills packs in time order with a 6px gap, up to 3 tracks, and returns overflow as hidden', () => {
  const packed = packPills(500, [
    // Out of order: x = 150 packs after x = 100 and overlaps 100..200.
    { x: 150, width: 100 },
    { x: 100, width: 100 },
    // Exactly 5px gap after 100..200 (ends at 200, 205 < 206) -> moves to track 2.
    { x: 205, width: 80 },
    // Overlaps track 0 (until 200), track 1 (until 250), and track 2 (until 285) -> hidden.
    { x: 205, width: 90 },
    // At x = 206 (exactly 6px after 100..200) -> reuses track 0.
    { x: 206, width: 70 },
    // Clamped to right edge of 500px band.
    { x: 460, width: 80 },
  ]);
  assert.deepEqual(packed, [
    { hidden: false, track: 1, x: 150, width: 100 },
    { hidden: false, track: 0, x: 100, width: 100 },
    { hidden: false, track: 2, x: 205, width: 80 },
    { hidden: true },
    { hidden: false, track: 0, x: 206, width: 70 },
    { hidden: false, track: 0, x: 420, width: 80 },
  ]);
});

void test('packPills uses compactWidth for past entries so they free room for later pills', () => {
  const packed = packPills(500, [
    { x: 50, width: 150, compactWidth: 50, past: true },
    { x: 120, width: 100 },
  ]);
  assert.deepEqual(packed, [
    { hidden: false, track: 0, x: 50, width: 50 },
    { hidden: false, track: 0, x: 120, width: 100 },
  ]);
});
