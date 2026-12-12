import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cyclePreview, overlappingKeys, pairsText, type RuleRow } from './series-rule.ts';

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
