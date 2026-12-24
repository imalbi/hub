import assert from 'node:assert/strict';
import { test } from 'node:test';
import { elides, longDay, mediumDay, shiftRows, shiftsInput, shortDay, spanEnds } from './proposal-shifts.ts';

const work = (day: string, start: string, end: string) => ({ day, start, end });
const usual = { start: '10:00', end: '13:00' };

void test('shiftRows says what goes away, what stays and what is already there', () => {
  const input = shiftsInput({
    person: 'Nives',
    days: [
      { day: '2027-01-06', start: null, end: null },
      work('2027-01-04', '16:00', '20:00'),
      work('2027-01-04', '08:00', '12:00'),
      work('2027-01-08', '15:00', '19:00'),
      work('2027-01-09', '09:00', '13:00'),
    ],
  });
  assert.equal(input.replace, true);
  const preview = [
    { day: '2027-01-04', usual: [usual], present: [] },
    { day: '2027-01-06', usual: [usual], present: [] },
    { day: '2027-01-08', usual: [], present: [{ start: '15:00', end: '19:00' }] },
    { day: '2027-01-09', usual: [], present: [] },
  ];
  const facts = (replace: boolean) =>
    shiftRows({ ...input, replace }, preview).map((row) => [row.day.slice(-2), row.times, row.replaced, row.unchanged]);
  assert.deepEqual(facts(true), [
    ['04', ['08:00 - 12:00', '16:00 - 20:00'], true, false],
    ['06', [], true, false],
    ['08', ['15:00 - 19:00'], false, true],
    ['09', ['09:00 - 13:00'], false, false],
  ]);
  // "Tieni entrambi" keeps the usual shift, except on a rest day.
  assert.deepEqual(
    facts(false).map(([, , replaced]) => replaced),
    [false, true, false, false],
  );
});

void test('a day already as received still changes when a second usual shift goes away', () => {
  const input = { person: 'Nives', days: [work('2026-12-31', '08:00', '15:00')], replace: true };
  const preview = [{ day: '2026-12-31', usual: [usual], present: [{ start: '08:00', end: '15:00' }] }];
  assert.equal(shiftRows(input, preview)[0]?.unchanged, false);
  assert.equal(shiftRows({ ...input, replace: false }, preview)[0]?.unchanged, true);
  // Before the preview nothing is called already there.
  assert.equal(shiftRows(input)[0]?.unchanged, false);
});

void test('shiftsInput drops what is not a shift', () => {
  assert.deepEqual(shiftsInput({ person: 3, days: [{ day: 4 }, null], replace: false }), {
    person: '',
    days: [],
    replace: false,
  });
});

void test('dates read as on the approved board', () => {
  assert.equal(longDay('2026-12-31'), 'giovedì 31 dicembre');
  assert.equal(mediumDay('2026-12-31'), 'gio 31 dicembre');
  assert.equal(shortDay('2027-01-04'), 'lun 4');
  assert.deepEqual(spanEnds('2027-01-04', '2027-01-09'), {
    from: '4',
    to: '9 gennaio',
    weekdayFrom: 'lunedì 4',
    weekdayTo: 'sabato 9 gennaio',
  });
  assert.equal(spanEnds('2026-12-28', '2027-01-02').from, '28 dicembre');
  assert.deepEqual(['8', '11 gennaio', '18', '1'].map(elides), [true, true, false, false]);
});

void test('shiftsInput turns a rest span into days, without its exceptions and the days that have times', () => {
  const input = shiftsInput({
    person: 'Nives',
    days: [work('2027-01-02', '08:00', '15:00')],
    rest: { from: '2026-12-30', to: '2027-01-03', except: ['2026-12-31'] },
  });
  assert.deepEqual(
    input.days.map(({ day, start }) => [day, start]),
    [
      ['2026-12-30', null],
      ['2027-01-01', null],
      ['2027-01-02', '08:00'],
      ['2027-01-03', null],
    ],
  );
  assert.deepEqual(shiftsInput({ person: 'Nives', rest: { from: 'x', to: '2027-01-03' } }).days, []);
  assert.ok(shiftsInput({ person: 'Nives', rest: { from: '2026-12-30', to: '2099-01-01' } }).days.length <= 40);
});
