import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../../db/index.ts';
import { createCalendar, receivedShiftsProblem, withRest } from './calendar.ts';

const THURSDAY = '2026-12-31';
const NEXT_THURSDAY = '2027-01-07';

/** Persona A has a usual shift on Thursday 10-13; the owner and Persona B have something that same day. */
function setup(days = [{ weekday: 4, start: '10:00', end: '13:00' }]) {
  const store = createCalendar(openDb(':memory:'));
  const { id: seriesId } = store.addSeries(
    { title: 'Turno', kind: 'shift', person: 'Persona A', days, every: null, fromDay: '2026-11-16', untilDay: null },
    'desk',
  );
  store.add({ title: 'Dentista', day: THURSDAY, start: '11:00' }, 'desk');
  store.add(
    { title: 'Turno', kind: 'shift', person: 'Persona B', day: THURSDAY, start: '10:00', end: '13:00' },
    'desk',
  );
  const on = (day: string, who = 'Persona A') =>
    store.range(day, day, [who]).map(({ start, end, kind }) => `${kind} ${start}-${end}`);
  return { store, seriesId, on };
}
const shift = (start: string | null, end: string | null, day = THURSDAY) => ({ day, start, end });

void test('a received shift replaces the usual one of that day and leaves the rest alone', () => {
  const { store, seriesId, on } = setup();
  store.addShifts({ person: 'persona a', days: [shift('08:00', '15:00')], replace: true }, 'desk');
  assert.deepEqual(on(THURSDAY), ['shift 08:00-15:00']);
  assert.deepEqual(on(NEXT_THURSDAY), ['shift 10:00-13:00']);
  assert.deepEqual(on(THURSDAY, 'owner'), ['event 11:00-null']);
  assert.deepEqual(on(THURSDAY, 'Persona B'), ['shift 10:00-13:00']);
  // The usual shift can come back from the calendar page, like any edited occurrence.
  store.restoreOccurrence(seriesId, THURSDAY);
  assert.deepEqual(on(THURSDAY), ['shift 10:00-13:00']);
});

void test('keep both adds the shift beside the usual one', () => {
  const { store, on } = setup();
  store.addShifts({ person: 'Persona A', days: [shift('14:00', '18:00')], replace: false }, 'desk');
  assert.deepEqual(on(THURSDAY), ['shift 10:00-13:00', 'shift 14:00-18:00']);
});

void test('both pairs of a split day are replaced, by one shift or by two', () => {
  const split = [
    { weekday: 4, start: '10:00', end: '13:00' },
    { weekday: 4, start: '15:00', end: '18:00' },
  ];
  const one = setup(split);
  one.store.addShifts({ person: 'Persona A', days: [shift('08:00', '15:00')], replace: true }, 'desk');
  assert.deepEqual(one.on(THURSDAY), ['shift 08:00-15:00']);
  const two = setup();
  two.store.addShifts(
    { person: 'Persona A', days: [shift('08:00', '12:00'), shift('16:00', '20:00')], replace: true },
    'desk',
  );
  assert.deepEqual(two.on(THURSDAY), ['shift 08:00-12:00', 'shift 16:00-20:00']);
});

void test('the same times are not added twice, and a correction replaces the shift received before', () => {
  const { store, on } = setup();
  const send = (start: string, end: string) =>
    store.addShifts({ person: 'Persona A', days: [shift(start, end)], replace: true }, 'desk');
  send('08:00', '15:00');
  send('08:00', '15:00');
  assert.deepEqual(on(THURSDAY), ['shift 08:00-15:00']);
  send('09:00', '14:00');
  assert.deepEqual(on(THURSDAY), ['shift 09:00-14:00']);
  // A day with no usual shift takes a correction too.
  store.addShifts({ person: 'Persona A', days: [shift('09:00', '13:00', '2027-01-02')], replace: true }, 'desk');
  store.addShifts({ person: 'Persona A', days: [shift('10:00', '13:00', '2027-01-02')], replace: true }, 'desk');
  assert.deepEqual(on('2027-01-02'), ['shift 10:00-13:00']);
});

void test('a rest day removes the usual shift, also with keep both', () => {
  for (const replace of [true, false]) {
    const { store, on } = setup();
    store.addShifts({ person: 'Persona A', days: [shift(null, null)], replace }, 'desk');
    assert.deepEqual(on(THURSDAY), []);
    assert.deepEqual(on(NEXT_THURSDAY), ['shift 10:00-13:00']);
  }
});

void test('one bad day saves nothing, and a day cannot be both rest and work', () => {
  const { store, on } = setup();
  const bad = (days: ReturnType<typeof shift>[]) =>
    assert.throws(() => store.addShifts({ person: 'Persona A', days, replace: true }, 'desk'));
  bad([shift('08:00', '15:00'), shift('08:00', null, NEXT_THURSDAY)]);
  bad([shift('08:00', '15:00'), shift(null, null)]);
  bad([shift('08:00', '15:00'), shift('08:00', '15:00')]);
  assert.deepEqual(on(THURSDAY), ['shift 10:00-13:00']);
});

void test('the preview says what each day has now and what is already there, and writes nothing', () => {
  const { store, on } = setup();
  const days = [shift('08:00', '15:00'), shift('10:00', '13:00', NEXT_THURSDAY), shift('09:00', '13:00', '2027-01-02')];
  assert.deepEqual(store.previewShifts('Persona A', days), [
    { day: THURSDAY, usual: [{ start: '10:00', end: '13:00' }], present: [] },
    { day: NEXT_THURSDAY, usual: [], present: [{ start: '10:00', end: '13:00' }] },
    { day: '2027-01-02', usual: [], present: [] },
  ]);
  assert.deepEqual(store.previewShifts('Sconosciuta', [shift('08:00', '15:00')]), [
    { day: THURSDAY, usual: [], present: [] },
  ]);
  assert.deepEqual(on(THURSDAY), ['shift 10:00-13:00']);
});

void test('a rest span frees every day but its exceptions, and a day with times wins over it', () => {
  const { store, on } = setup();
  // Two weeks of Thursdays: the first is an exception already right, the second is inside the span.
  store.addShifts(
    {
      person: 'Persona A',
      days: [shift('08:00', '15:00', '2027-01-02')],
      rest: { from: '2026-12-30', to: NEXT_THURSDAY, except: [THURSDAY] },
      replace: true,
    },
    'desk',
  );
  assert.deepEqual(on(THURSDAY), ['shift 10:00-13:00']);
  assert.deepEqual(on(NEXT_THURSDAY), []);
  assert.deepEqual(on('2027-01-02'), ['shift 08:00-15:00']);
  assert.deepEqual(on('2027-01-14'), ['shift 10:00-13:00']);
});

void test('a rest span runs over the year end, and one that is empty or too long is refused', () => {
  assert.deepEqual(
    withRest([], { from: '2026-12-31', to: '2027-01-02' }).map(({ day }) => day),
    ['2026-12-31', '2027-01-01', '2027-01-02'],
  );
  assert.equal(receivedShiftsProblem(withRest([], { from: '2026-12-24', to: '2027-01-06' })), null);
  assert.match(receivedShiftsProblem(withRest([], { from: '2026-12-24', to: '2027-01-07' })) ?? '', /At most 14/);
  assert.match(receivedShiftsProblem(withRest([], { from: '2026-12-24', to: '2099-01-01' })) ?? '', /At most 14/);
  assert.match(receivedShiftsProblem(withRest([], { from: '2027-01-02', to: '2027-01-01' })) ?? '', /No day/);
});
