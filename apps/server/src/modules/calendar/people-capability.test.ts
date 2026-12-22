import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../../db/index.ts';
import { createCalendar } from './calendar.ts';

const day = '2026-12-26';

void test('ensurePerson reuses a name whatever its case, and creates a new one once', () => {
  const store = createCalendar(openDb(':memory:'));
  const nives = store.ensurePerson('Nives');
  assert.deepEqual(store.ensurePerson('  nIVES '), nives);
  assert.equal(store.contacts().length, 1);
  assert.throws(() => store.ensurePerson(' '), { code: 'BAD_REQUEST' });
  assert.throws(() => store.ensurePerson('owner'), { code: 'BAD_REQUEST' });
});

void test('renamePerson refuses a taken name and an unknown person, and accepts a change of case', () => {
  const store = createCalendar(openDb(':memory:'));
  const nives = store.ensurePerson('Nives');
  store.ensurePerson('Ottone');
  assert.throws(() => store.renamePerson(nives.id, 'OTTONE'), { code: 'CONFLICT' });
  assert.throws(() => store.renamePerson('missing', 'Zelda'), { code: 'NOT_FOUND' });
  store.renamePerson(nives.id, 'NIVES');
  assert.equal(store.ensurePerson('nives').name, 'NIVES');
});

void test('eventsWith lists the events of a person, newest first, with everyone in them, removed ones left out', () => {
  const store = createCalendar(openDb(':memory:'));
  const old = store.add({ title: 'Cena', day: '2026-12-12', start: '20:30' }, 'desk');
  const next = store.add({ title: 'Pranzo', day, start: '13:00', place: 'da Ottone' }, 'desk');
  const gone = store.add({ title: 'Annullato', day }, 'desk');
  const other = store.add({ title: 'Senza Nives', day }, 'desk');
  store.setWith(old.id, ['Nives']);
  store.setWith(next.id, ['Ottone', 'Nives']);
  store.setWith(gone.id, ['Nives']);
  store.setWith(other.id, ['Ottone']);
  store.setRemoved(gone.id, true);
  const nives = store.ensurePerson('Nives');
  assert.deepEqual(
    store.eventsWith(nives.id).map((event) => [event.title, event.place, event.people.map((person) => person.name)]),
    [
      ['Pranzo', 'da Ottone', ['Ottone', 'Nives']],
      ['Cena', null, ['Nives']],
    ],
  );
  store.setRemoved(gone.id, false);
  assert.equal(store.eventsWith(nives.id).length, 3);
  assert.deepEqual(store.eventsWith('missing'), []);
});

void test('an update keeps the times it leaves out, null clears them, and a new start drops the old end', () => {
  const store = createCalendar(openDb(':memory:'));
  const { id } = store.add({ title: 'Cena', day, start: '19:00', end: '21:00' }, 'desk');
  const times = () => {
    const [event] = store.range(day, day, 'owner');
    return [event?.title, event?.start, event?.end];
  };
  store.update(id, { title: 'Cena da Nives', day });
  assert.deepEqual(times(), ['Cena da Nives', '19:00', '21:00']);
  store.update(id, { title: 'Cena da Nives', day, start: '20:00' });
  assert.deepEqual(times(), ['Cena da Nives', '20:00', null]);
  store.update(id, { title: 'Cena da Nives', day, start: null, end: null });
  assert.deepEqual(times(), ['Cena da Nives', null, null]);
});
