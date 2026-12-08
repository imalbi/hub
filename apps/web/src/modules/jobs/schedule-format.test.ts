import assert from 'node:assert/strict';
import test from 'node:test';
import {
  activeWeekdaysInOrder,
  classifySkipReason,
  hasWeekday,
  isValidTime,
  joinWeekdayAbbreviations,
  lastRunWhenParts,
  nextRunParts,
  outcomeTone,
  toggleWeekday,
} from './schedule-format.ts';

void test('weekday bitmask toggles and keeps Monday-first display order', () => {
  // Monday (1) | Wednesday (3) | Friday (5) = 2 + 8 + 32 = 42
  let mask: number | null = null;
  mask = toggleWeekday(mask, 1);
  mask = toggleWeekday(mask, 5);
  mask = toggleWeekday(mask, 3);
  assert.equal(mask, 42);
  assert.equal(hasWeekday(mask, 1), true);
  assert.equal(hasWeekday(mask, 0), false);
  assert.deepEqual(activeWeekdaysInOrder(mask), [1, 3, 5]);
  assert.equal(
    joinWeekdayAbbreviations(activeWeekdaysInOrder(mask), {
      0: 'Dom',
      1: 'Lun',
      2: 'Mar',
      3: 'Mer',
      4: 'Gio',
      5: 'Ven',
      6: 'Sab',
    }),
    'Lun, mer, ven',
  );

  // Sunday (bit 0) displays last after Saturday
  mask = toggleWeekday(mask, 0);
  assert.deepEqual(activeWeekdaysInOrder(mask), [1, 3, 5, 0]);

  // Clearing every bit normalizes back to null (meaning all days)
  mask = toggleWeekday(mask, 1);
  mask = toggleWeekday(mask, 3);
  mask = toggleWeekday(mask, 5);
  mask = toggleWeekday(mask, 0);
  assert.equal(mask, null);
  assert.deepEqual(activeWeekdaysInOrder(127), []);
});

void test('time validation enforces HH:MM 24h range', () => {
  assert.equal(isValidTime('00:00'), true);
  assert.equal(isValidTime('23:59'), true);
  assert.equal(isValidTime('02:30'), true);
  assert.equal(isValidTime('24:00'), false);
  assert.equal(isValidTime('2:30'), false);
  assert.equal(isValidTime('12:60'), false);
});

void test('nextRunParts and lastRunWhenParts classify today, tomorrow, yesterday, and weekdays', () => {
  const now = new Date(2026, 4, 4, 14, 0, 0).getTime(); // Monday May 4, 2026 14:00
  const todayLate = new Date(2026, 4, 4, 23, 30, 0).getTime();
  const tomorrow = new Date(2026, 4, 5, 2, 30, 0).getTime();
  const fridayNext = new Date(2026, 4, 8, 7, 0, 0).getTime();
  const todayEarly = new Date(2026, 4, 4, 2, 30, 0).getTime();
  const yesterday = new Date(2026, 4, 3, 18, 15, 0).getTime();
  const fridayPrev = new Date(2026, 4, 1, 7, 0, 0).getTime();

  assert.deepEqual(nextRunParts(todayLate, now), { kind: 'today', time: '23:30' });
  assert.deepEqual(nextRunParts(tomorrow, now), { kind: 'tomorrow', time: '02:30' });
  assert.deepEqual(nextRunParts(fridayNext, now), { kind: 'weekday', jsDay: 5, time: '07:00' });

  assert.deepEqual(lastRunWhenParts(todayEarly, now), { kind: 'today', time: '02:30' });
  assert.deepEqual(lastRunWhenParts(yesterday, now), { kind: 'yesterday', time: '18:15' });
  assert.deepEqual(lastRunWhenParts(fridayPrev, now), { kind: 'weekday', jsDay: 5, time: '07:00' });
});

void test('classifySkipReason maps allowlisted precondition reasons only and hides raw failures', () => {
  assert.equal(classifySkipReason('skipped', 'Peer node offline'), 'pc_off');
  assert.equal(classifySkipReason('skipped', 'Module is off'), 'module_off');
  assert.equal(classifySkipReason('skipped', 'Action unavailable'), 'unavailable');
  assert.equal(classifySkipReason('skipped', 'ENOENT: /var/lib/hub/secret leaked'), null);
  assert.equal(classifySkipReason('failed', 'Secret token error'), null);
  assert.equal(outcomeTone('ok', true), 'success');
  assert.equal(outcomeTone('failed', true), 'danger');
  assert.equal(outcomeTone('skipped', true), 'muted');
  assert.equal(outcomeTone('ok', false), 'muted');
});
