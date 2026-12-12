import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expandSeries, type Series } from './series.ts';

const series: Series = {
  id: 'weekly',
  title: 'Turno',
  kind: 'shift',
  person: 'Persona A',
  source: 'desk',
  fromDay: '2026-11-16',
  untilDay: null,
  days: [
    { weekday: 1, start: '09:00', end: '13:30' },
    { weekday: 2, start: '09:00', end: '17:00' },
    { weekday: 3, start: '09:30', end: '17:00' },
    { weekday: 4, start: '10:00', end: '13:00' },
    { weekday: 5, start: '09:00', end: '16:30' },
  ],
};

void test('expands the matching weekdays with their own times and unique ids', () => {
  const common = { title: 'Turno', kind: 'shift', person: 'Persona A', source: 'desk', seriesId: 'weekly' };
  assert.deepEqual(expandSeries(series, '2026-11-16', '2026-11-22', []), [
    {
      ...common,
      id: 'series:weekly:2026-11-16',
      day: '2026-11-16',
      seriesDay: '2026-11-16',
      start: '09:00',
      end: '13:30',
    },
    {
      ...common,
      id: 'series:weekly:2026-11-17',
      day: '2026-11-17',
      seriesDay: '2026-11-17',
      start: '09:00',
      end: '17:00',
    },
    {
      ...common,
      id: 'series:weekly:2026-11-18',
      day: '2026-11-18',
      seriesDay: '2026-11-18',
      start: '09:30',
      end: '17:00',
    },
    {
      ...common,
      id: 'series:weekly:2026-11-19',
      day: '2026-11-19',
      seriesDay: '2026-11-19',
      start: '10:00',
      end: '13:00',
    },
    {
      ...common,
      id: 'series:weekly:2026-11-20',
      day: '2026-11-20',
      seriesDay: '2026-11-20',
      start: '09:00',
      end: '16:30',
    },
  ]);
});

void test('honours bounds and skips and keeps overnight shifts on their start day', () => {
  assert.deepEqual(expandSeries(series, '2026-11-01', '2026-11-15', []), []);
  const overnight = {
    ...series,
    untilDay: '2026-11-18',
    days: [{ weekday: 1, start: '22:00', end: '01:00' }, ...series.days.slice(1)],
  };
  assert.deepEqual(
    expandSeries(overnight, '2026-11-16', '2026-11-22', ['2026-11-17']).map(({ day, end }) => [day, end]),
    [
      ['2026-11-16', '01:00'],
      ['2026-11-18', '17:00'],
    ],
  );
});

const cycle: Series = {
  id: 'cycle',
  title: 'Turno',
  kind: 'shift',
  person: 'Persona B',
  source: 'desk',
  fromDay: '2026-12-11',
  untilDay: null,
  every: 6,
  days: [
    { offset: 0, start: '07:00', end: '15:00' },
    { offset: 1, start: '07:00', end: '15:00' },
    { offset: 2, start: '07:00', end: '10:00' },
    { offset: 2, start: '15:00', end: '20:00' },
    { offset: 3, start: '15:00', end: '23:00' },
  ],
};

void test('a cycle counts from fromDay, gives split days a slot id and leaves rest days empty', () => {
  const events = expandSeries(cycle, '2026-12-11', '2026-12-18', []);
  assert.deepEqual(
    events.map(({ id, day, start, end }) => [id, day, start, end]),
    [
      ['series:cycle:2026-12-11', '2026-12-11', '07:00', '15:00'],
      ['series:cycle:2026-12-12', '2026-12-12', '07:00', '15:00'],
      ['series:cycle:2026-12-13', '2026-12-13', '07:00', '10:00'],
      ['series:cycle:2026-12-13:1', '2026-12-13', '15:00', '20:00'],
      ['series:cycle:2026-12-14', '2026-12-14', '15:00', '23:00'],
      ['series:cycle:2026-12-17', '2026-12-17', '07:00', '15:00'],
      ['series:cycle:2026-12-18', '2026-12-18', '07:00', '15:00'],
    ],
  );
  assert.equal(events[3]?.seriesDay, '2026-12-13:1');
  // A window that starts mid-cycle keeps the anchor.
  assert.deepEqual(
    expandSeries(cycle, '2026-12-13', '2026-12-13', ['2026-12-13']).map((event) => event.id),
    ['series:cycle:2026-12-13:1'],
  );
});

void test('a weekly series keeps its ids and takes a second pair on the same weekday', () => {
  const split: Series = {
    ...series,
    days: [
      { weekday: 1, start: '07:00', end: '10:00' },
      { weekday: 1, start: '15:00', end: '20:00' },
    ],
  };
  assert.deepEqual(
    expandSeries(split, '2026-11-16', '2026-11-16', []).map((event) => event.id),
    ['series:weekly:2026-11-16', 'series:weekly:2026-11-16:1'],
  );
  assert.deepEqual(
    expandSeries(series, '2026-11-16', '2026-11-16', []).map((event) => event.id),
    ['series:weekly:2026-11-16'],
  );
});
