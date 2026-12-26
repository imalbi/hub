import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../../db/index.ts';
import { createCalendar, createLinkedCalendar } from './calendar.ts';
import { createBrief } from './brief.ts';
import { configSchema } from '../../core/config.ts';
import { createInbox, scopeInboxWriter } from '../../core/inbox.ts';
import { createCalendarSecretary } from './secretary.ts';
import { testLlm } from '../../testing/llm.ts';

process.env.NODE_ENV = 'test';
const fields = { title: 'Colloquio Vetrix (Meet)', day: '2026-12-14', start: '11:15', end: null };

function open() {
  const db = openDb(':memory:');
  const { calendar, capability } = createLinkedCalendar(db);
  return { db, calendar, linked: capability };
}
const today = (calendar: ReturnType<typeof createCalendar>) => calendar.range('2026-12-14', '2026-12-14', 'owner');

void test('C1: upsertLinked creates one owner event, moves it on the next call and removeLinked deletes it', (t) => {
  const { db, calendar, linked } = open();
  t.after(() => db.$client.close());
  linked.upsertLinked('lavoro:interview:8', fields);
  linked.upsertLinked('lavoro:interview:8', { ...fields, start: '12:00', end: '13:00' });
  const [event, ...rest] = today(calendar);
  assert.equal(rest.length, 0);
  assert.deepEqual([event?.source, event?.start, event?.end, event?.whose], ['lavoro', '12:00', '13:00', 'owner']);
  linked.removeLinked('lavoro:interview:8');
  assert.deepEqual(today(calendar), []);
});

void test('C2: ensureLinked adopts a same-day, same-start owner event naming the company, once', (t) => {
  const { db, calendar, linked } = open();
  t.after(() => db.$client.close());
  const hand = calendar.add({ title: 'Colloquio Vetrix (Google Meet)', day: '2026-12-14', start: '11:15' }, 'desk');
  calendar.add({ title: 'Altro', day: '2026-12-14', start: '11:15' }, 'desk');
  linked.ensureLinked('lavoro:interview:8', fields, 'Vetrix');
  linked.ensureLinked('lavoro:interview:8', fields, 'Vetrix');
  const events = today(calendar);
  assert.equal(events.length, 2);
  assert.equal(events.find((event) => event.id === hand.id)?.title, 'Colloquio Vetrix (Google Meet)');
  // The adopted event is the linked one now: an update lands on it.
  linked.upsertLinked('lavoro:interview:8', { ...fields, start: '12:00' });
  assert.equal(today(calendar).find((event) => event.id === hand.id)?.start, '12:00');
});

void test('C2: ensureLinked never recreates a linked event soft-deleted in Calendario, upsertLinked restores it', (t) => {
  const { db, calendar, linked } = open();
  t.after(() => db.$client.close());
  linked.ensureLinked('lavoro:interview:8', fields);
  const [event] = today(calendar);
  calendar.setRemoved(event?.id ?? '', true);
  linked.ensureLinked('lavoro:interview:8', fields);
  assert.deepEqual(today(calendar), []);
  linked.upsertLinked('lavoro:interview:8', fields);
  assert.equal(today(calendar).length, 1);
});

void test('C3: the Brief and the 30-minute reminder see a linked event', async (t) => {
  const { db, linked } = open();
  t.after(() => db.$client.close());
  linked.upsertLinked('lavoro:interview:8', fields);
  const at = new Date(2026, 11, 14, 10, 50);
  const brief = createBrief({
    db,
    config: configSchema.parse({ assistant: { enabled: true } }).assistant,
    log: { warn() {} },
    now: () => at,
    llm: testLlm(async () =>
      Response.json({ message: { content: JSON.stringify({ bullets: ['Colloquio alle 11:15.'] }) } }),
    ),
  });
  assert.equal((await brief.ensureToday()).counts.calendar, 1);
  const inbox = createInbox({ db, now: () => at.getTime() });
  const secretary = createCalendarSecretary({
    calendar: createCalendar(db, () => at),
    inbox: scopeInboxWriter(inbox.writer, 'calendar'),
    config: { enabled: true, leadMinutes: 30 },
    log: { warn() {} },
    now: () => at,
  });
  assert.equal(secretary.tick(), 1);
});

void test('C5: a calendar with no linked event behaves as before and source_ref is nullable', (t) => {
  const { db, calendar } = open();
  t.after(() => db.$client.close());
  calendar.add({ title: 'Dentista', day: '2026-12-14' }, 'desk');
  const column = db.$client
    .prepare('PRAGMA table_info(calendar_events)')
    .all()
    .find((c) => c.name === 'source_ref');
  assert.equal(column?.notnull, 0);
  assert.equal(today(calendar).length, 1);
});

void test('C6: an edit, removal and restore of a linked event reach the listener; the capability own writes and other events do not', (t) => {
  const { db, calendar, linked } = open();
  t.after(() => db.$client.close());
  const seen: string[] = [];
  const off = linked.onLinkedChange('lavoro:interview:', (change) =>
    seen.push(`${change.ref} ${change.day} ${change.start} ${change.removed}`),
  );
  linked.upsertLinked('lavoro:interview:8', fields);
  linked.upsertLinked('lavoro:interview:8', fields);
  linked.upsertLinked('mail:thread:1', { ...fields, title: 'Altro' });
  assert.deepEqual(seen, []);
  const [event] = today(calendar);
  calendar.update(event?.id ?? '', { title: 'Colloquio', day: '2026-12-15', start: '09:00' });
  calendar.setRemoved(event?.id ?? '', true);
  calendar.setRemoved(event?.id ?? '', false);
  const other = calendar.range('2026-12-14', '2026-12-14', 'owner')[0];
  calendar.setRemoved(other?.id ?? '', true);
  off();
  calendar.setRemoved(event?.id ?? '', true);
  assert.deepEqual(seen, [
    'lavoro:interview:8 2026-12-15 09:00 false',
    'lavoro:interview:8 2026-12-15 09:00 true',
    'lavoro:interview:8 2026-12-15 09:00 false',
  ]);
});

void test('ownerAllDayEvents returns owner all-day events and excludes timed events and relatives', (t) => {
  const { db, calendar, linked } = open();
  t.after(() => db.$client.close());
  calendar.add({ title: 'Gita', day: '2026-12-15' }, 'desk');
  calendar.add({ title: 'Dentista', day: '2026-12-15', start: '10:00' }, 'desk');
  calendar.add(
    { title: 'Turno', kind: 'shift', person: 'Persona A', day: '2026-12-15', start: '06:00', end: '14:00' },
    'desk',
  );
  calendar.add({ title: 'Evento familiare', day: '2026-12-16', person: 'Persona A' }, 'desk');
  assert.deepEqual(linked.ownerAllDayEvents('2026-12-14', '2026-12-17'), [{ day: '2026-12-15', title: 'Gita' }]);
});

void test('ownerTimedEvents returns owner timed events, excludes shifts, relatives, all-day and out-of-range days', (t) => {
  const { db, calendar, linked } = open();
  t.after(() => db.$client.close());
  calendar.add({ title: 'Prima', day: '2026-12-13', start: '09:00', end: '10:00' }, 'desk');
  calendar.add({ title: 'Inizio', day: '2026-12-14', start: '08:30', end: '09:30' }, 'desk');
  calendar.add({ title: 'Gita', day: '2026-12-15' }, 'desk');
  calendar.add({ title: 'Dentista', day: '2026-12-15', start: '10:00' }, 'desk');
  calendar.add(
    { title: 'Turno', kind: 'shift', person: 'Persona A', day: '2026-12-15', start: '06:00', end: '14:00' },
    'desk',
  );
  calendar.add(
    { title: 'Visita familiare', day: '2026-12-16', start: '15:00', end: '16:00', person: 'Persona A' },
    'desk',
  );
  calendar.add({ title: 'Fine', day: '2026-12-17', start: '18:00', end: '19:00' }, 'desk');
  calendar.add({ title: 'Dopo', day: '2026-12-18', start: '09:00', end: '10:00' }, 'desk');
  assert.deepEqual(linked.ownerTimedEvents('2026-12-14', '2026-12-17'), [
    { day: '2026-12-14', start: '08:30', end: '09:30', title: 'Inizio' },
    { day: '2026-12-15', start: '10:00', end: null, title: 'Dentista' },
    { day: '2026-12-17', start: '18:00', end: '19:00', title: 'Fine' },
  ]);
});
