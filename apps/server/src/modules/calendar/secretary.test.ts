import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../../db/index.ts';
import { createCalendar } from './calendar.ts';
import { createInbox, scopeInboxWriter } from '../../core/inbox.ts';
import { createCalendarSecretary } from './secretary.ts';

function isoWeekday(day: string): number {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday === 0 ? 7 : weekday;
}

function makeLogger() {
  const warnings: unknown[] = [];
  return {
    warnings,
    log: {
      warn(entry: unknown) {
        warnings.push(entry);
      },
    },
  };
}

void test('C1 writes one inbox row per upcoming event across many ticks, never two, with real rounded minutes left', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  let current = new Date(2026, 11, 11, 9, 30, 0, 0);
  const now = () => current;
  const calendar = createCalendar(db, now);
  const inbox = createInbox({ db, now: () => current.getTime() });
  const { log } = makeLogger();
  const secretary = createCalendarSecretary({
    calendar,
    inbox: scopeInboxWriter(inbox.writer, 'calendar'),
    config: { enabled: true, leadMinutes: 30 },
    log,
    now,
  });

  calendar.add({ title: 'Visita medica', day: '2026-12-11', start: '10:00', end: '11:00' }, 'desk');
  calendar.add({ title: 'Telefonata', day: '2026-12-11', start: '09:42' }, 'desk');
  calendar.add({ title: 'Troppo presto', day: '2026-12-11', start: '10:01' }, 'desk');
  calendar.add({ title: 'Ultimo minuto', day: '2026-12-11', start: '09:31' }, 'desk');

  assert.equal(secretary.tick(), 3);
  const firstItems = inbox.list();
  assert.equal(firstItems.length, 3);
  assert.deepEqual(
    firstItems.map((item) => ({
      writer: item.writer,
      title: item.title,
      summary: item.summary,
      link: item.link,
    })),
    [
      {
        writer: 'calendar',
        title: 'Tra 30 minuti: Visita medica',
        summary: 'Visita medica, dalle 10:00 alle 11:00',
        link: '/desk/calendar',
      },
      {
        writer: 'calendar',
        title: 'Tra 12 minuti: Telefonata',
        summary: 'Telefonata, alle 09:42',
        link: '/desk/calendar',
      },
      {
        writer: 'calendar',
        title: 'Tra 1 minuto: Ultimo minuto',
        summary: 'Ultimo minuto, alle 09:31',
        link: '/desk/calendar',
      },
    ],
  );

  // Subsequent ticks as time gets closer never write a duplicate for already-notified occurrences,
  // while an occurrence that enters the lead window on a later tick is written with true minutes left.
  current = new Date(2026, 11, 11, 9, 45, 0, 0);
  assert.equal(secretary.tick(), 1);
  current = new Date(2026, 11, 11, 9, 55, 0, 0);
  assert.equal(secretary.tick(), 0);
  const allTitles = inbox.list().map((item) => item.title);
  assert.equal(allTitles.length, 4);
  assert.ok(allTitles.includes('Tra 16 minuti: Troppo presto'));
});

void test('C1 includes series occurrences, respects skips and edited single occurrences, and handles moved starts', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  let current = new Date(2026, 11, 11, 14, 40, 0, 0);
  const now = () => current;
  const calendar = createCalendar(db, now);
  const inbox = createInbox({ db, now: () => current.getTime() });
  const { log } = makeLogger();
  const secretary = createCalendarSecretary({
    calendar,
    inbox: scopeInboxWriter(inbox.writer, 'calendar'),
    config: { enabled: true, leadMinutes: 30 },
    log,
    now,
  });

  const series = calendar.addSeries(
    {
      title: 'Riunione settimanale',
      kind: 'event',
      person: null,
      days: [{ weekday: isoWeekday('2026-12-11'), start: '15:00', end: '15:30' }],
      fromDay: '2026-12-04',
      untilDay: null,
    },
    'desk',
  );
  const skippedSeries = calendar.addSeries(
    {
      title: 'Da saltare',
      kind: 'event',
      person: null,
      days: [{ weekday: isoWeekday('2026-12-11'), start: '15:05', end: null }],
      fromDay: '2026-12-11',
      untilDay: null,
    },
    'desk',
  );
  calendar.editOccurrence(skippedSeries.id, '2026-12-11', null);
  const editedSeries = calendar.addSeries(
    {
      title: 'Originale',
      kind: 'event',
      person: null,
      days: [{ weekday: isoWeekday('2026-12-11'), start: '15:08', end: null }],
      fromDay: '2026-12-11',
      untilDay: null,
    },
    'desk',
  );
  calendar.editOccurrence(editedSeries.id, '2026-12-11', {
    title: 'Spostata',
    day: '2026-12-11',
    start: '15:02',
    end: null,
  });

  assert.equal(secretary.tick(), 2);
  assert.deepEqual(
    inbox.list().map((item) => item.title),
    ['Tra 22 minuti: Spostata', 'Tra 20 minuti: Riunione settimanale'],
  );

  // Moving a single event to a new start time produces a new dedupe key and notifies once for the new time.
  const single = calendar.add({ title: 'Dentista', day: '2026-12-11', start: '15:04' }, 'desk');
  assert.equal(secretary.tick(), 1);
  calendar.update(single.id, { title: 'Dentista', day: '2026-12-11', start: '15:10' });
  assert.equal(secretary.tick(), 1);
  assert.equal(secretary.tick(), 0);
  assert.ok(inbox.list().some((item) => item.title === 'Tra 24 minuti: Dentista'));
  assert.ok(inbox.list().some((item) => item.title === 'Tra 30 minuti: Dentista'));

  // Next week's occurrence of the series (plus any unskipped weekly series) gets its own dedupe key.
  current = new Date(2026, 11, 18, 14, 50, 0, 0);
  assert.equal(secretary.tick(), 3);
  assert.ok(inbox.list().some((item) => item.title === 'Tra 10 minuti: Riunione settimanale') && series.id.length > 0);
});

void test('C1 skips all-day, already-started, shift and relative occurrences, and writes nothing when turned off', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const current = new Date(2026, 11, 11, 10, 0, 0, 0);
  const now = () => current;
  const calendar = createCalendar(db, now);
  const inbox = createInbox({ db, now: () => current.getTime() });
  const { log } = makeLogger();

  calendar.add({ title: 'Tutto il giorno', day: '2026-12-11' }, 'desk');
  calendar.add({ title: 'Appena iniziato', day: '2026-12-11', start: '10:00' }, 'desk');
  calendar.add({ title: 'Gia passato', day: '2026-12-11', start: '09:50' }, 'desk');
  calendar.add(
    { title: 'Turno famiglia', day: '2026-12-11', start: '10:15', end: '18:00', kind: 'shift', person: 'Alex' },
    'desk',
  );
  calendar.add({ title: 'Appuntamento valido', day: '2026-12-11', start: '10:15' }, 'desk');
  // A relative's plain 10:20 event is on their calendar, not the owner's: no reminder.
  calendar.add({ title: 'Visita di Alex', day: '2026-12-11', start: '10:20', person: 'Alex' }, 'desk');

  const disabledSecretary = createCalendarSecretary({
    calendar,
    inbox: scopeInboxWriter(inbox.writer, 'calendar'),
    config: { enabled: false, leadMinutes: 30 },
    log,
    now,
  });
  disabledSecretary.start();
  assert.equal(disabledSecretary.tick(), 0);
  assert.equal(inbox.list().length, 0);
  disabledSecretary.close();

  const activeSecretary = createCalendarSecretary({
    calendar,
    inbox: scopeInboxWriter(inbox.writer, 'calendar'),
    config: { enabled: true, leadMinutes: 30 },
    log,
    now,
  });
  assert.equal(activeSecretary.tick(), 1);
  assert.deepEqual(
    inbox.list().map((item) => item.title),
    ['Tra 15 minuti: Appuntamento valido'],
  );
});

void test('respects custom leadMinutes across midnight rollover and cleans up timer on close', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const current = new Date(2026, 11, 11, 23, 30, 0, 0);
  const now = () => current;
  const calendar = createCalendar(db, now);
  const inbox = createInbox({ db, now: () => current.getTime() });
  const { log, warnings } = makeLogger();

  calendar.add({ title: 'Dopo mezzanotte', day: '2026-12-12', start: '00:15' }, 'desk');

  const secretary = createCalendarSecretary({
    calendar,
    inbox: scopeInboxWriter(inbox.writer, 'calendar'),
    config: { enabled: true, leadMinutes: 60 },
    log,
    now,
    intervalMs: 60_000,
  });
  secretary.start();
  secretary.close();
  assert.equal(secretary.tick(), 0);
  assert.deepEqual(
    inbox.list().map((item) => item.title),
    ['Tra 45 minuti: Dopo mezzanotte'],
  );

  // Errors during a scheduled tick are logged without throwing out of start().
  const failing = createCalendarSecretary({
    calendar: {
      range() {
        throw new Error('boom');
      },
    },
    inbox: scopeInboxWriter(inbox.writer, 'calendar'),
    config: { enabled: true, leadMinutes: 30 },
    log,
    now,
    intervalMs: 60_000,
  });
  failing.start();
  failing.close();
  assert.equal(warnings.length, 1);
});
