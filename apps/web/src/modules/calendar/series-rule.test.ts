import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cyclePreview, firstSeriesDay, overlappingKeys, pairsText, type RuleRow } from './series-rule.ts';

const row = (key: number, start: string | null, end: string | null): RuleRow => ({ key, start, end });

void test('overlappingKeys flags overlapping or untimed second pairs only', () => {
  assert.deepEqual(
    [...overlappingKeys([row(0, '07:00', '10:00'), row(0, '15:00', '20:00'), row(1, '07:00', '15:00')])],
    [],
  );
  assert.deepEqual([...overlappingKeys([row(2, '07:00', '12:00'), row(2, '11:00', '20:00')])], [2]);
  assert.deepEqual([...overlappingKeys([row(3, '07:00', '12:00'), row(3, null, null)])], [3]);
  // an overnight pair runs into the next morning
  assert.deepEqual([...overlappingKeys([row(1, '22:00', '06:00'), row(1, '23:00', '23:30')])], [1]);
});

void test('pairsText shortens times and joins pairs', () => {
  assert.equal(pairsText([row(0, '07:00', '10:00'), row(0, '15:00', '20:30')]), '7-10 15-20:30');
});

void test('cyclePreview repeats the cycle and leaves rest days empty', () => {
  const days = cyclePreview([row(0, '07:00', '15:00'), row(1, '07:00', '15:00')], 3, 7);
  assert.deepEqual(
    days.map((day) => day.rows.length),
    [1, 1, 0, 1, 1, 0, 1],
  );
});

void test('firstSeriesDay finds the earliest weekly occurrence on or after fromDay', () => {
  // 2026-12-14 is Monday (weekday 1); Wednesday is 3 -> 2026-12-16.
  assert.equal(
    firstSeriesDay({
      fromDay: '2026-12-14',
      untilDay: null,
      days: [{ weekday: 3, start: '18:00', end: '19:00' }],
    }),
    '2026-12-16',
  );
  // Same day when weekday matches fromDay.
  assert.equal(
    firstSeriesDay({
      fromDay: '2026-12-14',
      untilDay: null,
      days: [{ weekday: 1, start: '09:00', end: '10:00' }],
    }),
    '2026-12-14',
  );
  // Multiple weekdays pick the earliest.
  assert.equal(
    firstSeriesDay({
      fromDay: '2026-12-15',
      untilDay: null,
      days: [
        { weekday: 5, start: '10:00', end: '11:00' },
        { weekday: 1, start: '10:00', end: '11:00' },
      ],
    }),
    '2026-12-18',
  );
  // Respects untilDay.
  assert.equal(
    firstSeriesDay({
      fromDay: '2026-12-14',
      untilDay: '2026-12-15',
      days: [{ weekday: 3, start: '18:00', end: '19:00' }],
    }),
    null,
  );
});

void test('firstSeriesDay handles cycle, monthly and yearly rules including short months and leap day', () => {
  assert.equal(
    firstSeriesDay({
      fromDay: '2026-12-14',
      every: 6,
      days: [
        { offset: 2, start: '06:00', end: '14:00' },
        { offset: 0, start: '14:00', end: '22:00' },
      ],
    }),
    '2026-12-14',
  );
  assert.equal(
    firstSeriesDay({
      fromDay: '2026-12-14',
      every: 6,
      days: [{ offset: 3, start: '06:00', end: '14:00' }],
    }),
    '2026-12-17',
  );
  // Monthly on 31 starting in Feb 2026 clamps to Feb 28.
  assert.equal(
    firstSeriesDay({
      fromDay: '2026-02-10',
      days: [{ monthDay: 31, start: null, end: null }],
    }),
    '2026-02-28',
  );
  // Yearly on Feb 29 starting in 2025 clamps to Feb 28, 2025.
  assert.equal(
    firstSeriesDay({
      fromDay: '2025-01-15',
      days: [{ month: 2, monthDay: 29, start: null, end: null }],
    }),
    '2025-02-28',
  );
  // Yearly on Feb 29 starting after Feb 28 in a non-leap year picks Feb 28 next year.
  assert.equal(
    firstSeriesDay({
      fromDay: '2025-03-01',
      days: [{ month: 2, monthDay: 29, start: null, end: null }],
    }),
    '2026-02-28',
  );
});
