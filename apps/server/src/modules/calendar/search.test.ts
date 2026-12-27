import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Fastify from 'fastify';
import { openDb } from '../../db/index.ts';
import { createSearchIndex } from '../../core/search.ts';
import { createCalendar } from './calendar.ts';
import { calendarSearchSource } from './search.ts';

// 2026-12-25 is a Friday, so the Mondays are 28/12, 4/1, 11/1.
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-cal-search-'));
  const dbPath = join(dir, 'hub.db');
  const db = openDb(dbPath);
  const clock = { at: new Date(2026, 11, 25, 12) };
  const calendar = createCalendar(db);
  const source = calendarSearchSource(db, () => clock.at);
  const index = createSearchIndex({
    dbPath,
    coreDb: db,
    log: Fastify().log,
  });
  index.register('calendar', source);
  t.after(() => {
    index.close();
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const find = async (query: string) => (await index.search({ query, limit: 10 })).rows;
  return { calendar, clock, source, find };
}

const lesson = {
  title: 'Lezione di clarinetto',
  kind: 'event' as const,
  person: null,
  fromDay: '2026-11-02',
  untilDay: null,
  days: [{ weekday: 1, start: '18:00', end: '19:00' }],
};

void test('a weekly series is one row, found by title, weekday and time, on its next day', async (t) => {
  const { calendar, find, source } = setup(t);
  const { id } = calendar.addSeries(lesson, 'test');
  for (const query of ['clarinetto', 'ogni lunedì', 'ogni settimana', '18:00']) {
    const rows = await find(query);
    assert.deepEqual(
      rows.map((row) => [row.id, row.title, row.day, row.href]),
      [[`series:${id}`, 'Lezione di clarinetto', '2026-12-28', '/desk/calendar?day=2026-12-28']],
      query,
    );
  }
  assert.equal((await source.rows()).length, 1);
});

void test('several weekdays, a cycle and an end date are said in words', async (t) => {
  const { calendar, find } = setup(t);
  calendar.addSeries(
    { ...lesson, untilDay: '2027-06-07', days: [...lesson.days, { weekday: 4, start: null, end: null }] },
    'test',
  );
  calendar.addSeries(
    { ...lesson, title: 'Annaffiare', every: 14, days: [{ offset: 0, start: null, end: null }] },
    'test',
  );
  assert.equal((await find('ogni lunedì e giovedì fino al 7 giugno 2027')).length, 1);
  assert.equal((await find('annaffiare ogni 2 settimane lunedì')).length, 1);
});

void test('a monthly and a yearly series are said in words, on their next day', async (t) => {
  const { calendar, find } = setup(t);
  calendar.addSeries({ ...lesson, title: 'Rata', days: [{ monthDay: 31, start: null, end: null }] }, 'test');
  const { id } = calendar.addSeries(
    { ...lesson, title: 'Anniversario', days: [{ month: 3, monthDay: 3, start: null, end: null }] },
    'test',
  );
  assert.deepEqual(
    (await find('ogni mese il 31')).map((row) => [row.title, row.day]),
    [['Rata', '2026-12-31']],
  );
  assert.deepEqual(
    (await find('ogni anno il 3 marzo')).map((row) => row.day),
    ['2027-03-03'],
  );
  // The next one cancelled: the year after is more than one expansion away.
  calendar.editOccurrence(id, '2027-03-03', null);
  assert.equal((await find('anniversario'))[0]?.day, '2028-03-03');
});

void test('the next day skips cancelled occurrences, follows moved ones and the local date', async (t) => {
  const { calendar, clock, find } = setup(t);
  const { id } = calendar.addSeries(lesson, 'test');
  const day = async () => (await find('clarinetto')).find((row) => row.id === `series:${id}`)?.day;
  assert.equal(await day(), '2026-12-28');
  calendar.editOccurrence(id, '2026-12-28', null);
  assert.equal(await day(), '2027-01-04');
  calendar.editOccurrence(id, '2027-01-04', {
    title: 'Lezione di clarinetto',
    day: '2026-12-30',
    place: 'Sala Verdi',
  });
  assert.equal(await day(), '2026-12-30');
  // The edited occurrence is an event of its own, found by what changed.
  assert.deepEqual(
    (await find('Sala Verdi')).map((row) => row.day),
    ['2026-12-30'],
  );
  clock.at = new Date(2026, 11, 31, 8);
  assert.equal(await day(), '2027-01-11');
  calendar.restoreOccurrence(id, '2026-12-28');
  calendar.restoreOccurrence(id, '2027-01-04');
  assert.equal(await day(), '2027-01-04');
});

void test('an ended series keeps its last day; a removed one has no row until restored', async (t) => {
  const { calendar, find } = setup(t);
  const { id } = calendar.addSeries({ ...lesson, untilDay: '2026-12-15' }, 'test');
  assert.equal((await find('clarinetto'))[0]?.day, '2026-12-14');
  calendar.updateSeries(id, { title: 'Lezione di fagotto' });
  assert.equal((await find('fagotto'))[0]?.day, '2026-12-14');
  calendar.setSeriesRemoved(id, true);
  assert.equal((await find('fagotto')).length, 0);
  calendar.setSeriesRemoved(id, false);
  assert.equal((await find('fagotto')).length, 1);
});

void test("a person's weekly shift is found by name and follows a rename; single events stay as they were", async (t) => {
  const { calendar, find, source } = setup(t);
  calendar.addSeries(
    {
      ...lesson,
      title: 'Turno',
      kind: 'shift',
      person: 'Ortensia',
      days: [{ weekday: 6, start: '08:00', end: '14:00' }],
    },
    'test',
  );
  const single = calendar.add({ title: 'Revisione bici', day: '2027-01-08', place: 'Officina Blu' }, 'test');
  assert.equal((await find('Ortensia ogni sabato'))[0]?.day, '2026-12-26');
  const person = calendar.people()[0];
  assert.ok(person);
  calendar.renamePerson(person.id, 'Clotilde');
  assert.equal((await find('Clotilde turno')).length, 1);
  assert.deepEqual(
    (await source.rows()).find((row) => row.id === single.id),
    {
      id: single.id,
      title: 'Revisione bici',
      text: 'Revisione bici 2027-01-08 Officina Blu',
      day: '2027-01-08',
      href: '/desk/calendar?day=2027-01-08',
    },
  );
});
