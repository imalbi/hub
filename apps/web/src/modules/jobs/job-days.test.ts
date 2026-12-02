import assert from 'node:assert/strict';
import { test } from 'node:test';
import { barValue, daysAgo, groupByDay } from './job-days.ts';

const at = (day: number, hour: number) => new Date(2026, 10, day, hour).getTime();
const job = (id: string, start: number, end: number | null) => ({
  id,
  status: 'completed',
  startedAt: start,
  endedAt: end,
});

void test('groups by local day and tracks the longest duration', () => {
  const now = at(1, 12);
  const groups = groupByDay(
    [
      job('a', at(1, 11), at(1, 11) + 5000),
      job('b', at(1, 9), at(1, 9) + 9000),
      job('c', at(30, 18), at(30, 18) + 1000),
    ],
    now,
  );
  assert.deepEqual(
    groups.map((g) => g.jobs.map((j) => j.id)),
    [['a', 'b'], ['c']],
  );
  assert.equal(groups[0]?.longest, 9000);
});

void test('bar value is clamped between 2% and 100%', () => {
  assert.equal(barValue(1, 1000), 0.02);
  assert.equal(barValue(500, 1000), 0.5);
  assert.equal(barValue(5000, 1000), 1);
});

void test('daysAgo counts calendar days', () => {
  assert.equal(daysAgo(at(1, 1), at(1, 23)), 0);
  assert.equal(daysAgo(at(29, 23), at(30, 1)), 1);
});
