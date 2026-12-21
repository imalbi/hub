import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../../db/index.ts';
import { createCalendar } from './calendar.ts';

void test('calendar.range filters removed series in SQL', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const calendar = createCalendar(db);
  const active = calendar.addSeries(
    {
      title: 'Attiva',
      kind: 'shift',
      person: null,
      days: [{ weekday: 1, start: '09:00', end: '12:00' }],
      every: null,
      fromDay: '2026-11-01',
      untilDay: '2026-11-30',
    },
    'desk',
  );
  calendar.addSeries(
    {
      title: 'Vecchia',
      kind: 'shift',
      person: null,
      days: [{ weekday: 1, start: '09:00', end: '12:00' }],
      every: null,
      fromDay: '2026-01-01',
      untilDay: '2026-01-31',
    },
    'desk',
  );
  const removed = calendar.addSeries(
    {
      title: 'Rimossa',
      kind: 'shift',
      person: null,
      days: [{ weekday: 1, start: '09:00', end: '12:00' }],
      every: null,
      fromDay: '2026-11-01',
      untilDay: '2026-11-30',
    },
    'desk',
  );
  calendar.setSeriesRemoved(removed.id, true);

  const queries: string[] = [];
  const original = db.$client.prepare.bind(db.$client);
  Object.defineProperty(db.$client, 'prepare', {
    configurable: true,
    value: (sql: string) => {
      queries.push(sql);
      return original(sql);
    },
  });

  const events = calendar.range('2026-11-01', '2026-11-30', 'all');
  assert.ok(events.length > 0);
  assert.ok(events.every((event) => event.seriesId === active.id));
  const seriesSql = queries
    .filter((sql) => sql.toLowerCase().includes('calendar_series'))
    .join('\n')
    .toLowerCase();
  assert.match(seriesSql, /where/);
  assert.match(seriesSql, /removed_at/);
});

void test('an occurrence moved past the end of its series keeps the series', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const calendar = createCalendar(db);
  const series = calendar.addSeries(
    {
      title: 'Turno',
      kind: 'shift',
      person: null,
      days: [{ weekday: 1, start: '09:00', end: '12:00' }],
      every: null,
      fromDay: '2026-11-01',
      untilDay: '2026-11-30',
    },
    'desk',
  );
  // 2026-11-30 is a Monday, the last occurrence; it moves into December.
  calendar.editOccurrence(series.id, '2026-11-30', {
    title: 'Turno',
    day: '2026-12-02',
    start: '09:00',
    end: '12:00',
    kind: 'event',
  });
  const moved = calendar.range('2026-12-01', '2026-12-31', 'all');
  assert.equal(moved.length, 1);
  assert.equal(moved[0]?.series?.id, series.id);
});
