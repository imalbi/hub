import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatWith, peopleByEvent, sameNameList } from './participants.ts';

void test('formatWith joins one, two and several names in Italian', () => {
  assert.equal(formatWith([]), null);
  assert.equal(formatWith(['Nives']), 'con Nives');
  assert.equal(formatWith(['Nives', 'Ottone']), 'con Nives e Ottone');
  assert.equal(formatWith(['Nives', 'Ottone', 'Berenice', 'Clizia']), 'con Nives, Ottone, Berenice e Clizia');
});

void test('sameNameList compares trimmed names ignoring case and keeping order', () => {
  assert.equal(sameNameList([], []), true);
  assert.equal(sameNameList(['Nives', ' Ottone '], ['nives', 'OTTONE']), true);
  assert.equal(sameNameList(['Nives', 'Ottone'], ['Ottone', 'Nives']), false);
  assert.equal(sameNameList(['Nives'], ['Nives', 'Ottone']), false);
});

void test('peopleByEvent indexes names by eventId and handles undefined', () => {
  assert.equal(peopleByEvent(undefined).size, 0);
  const map = peopleByEvent([
    { eventId: 'e1', people: [{ name: 'Nives' }, { name: 'Ottone' }] },
    { eventId: 'e2', people: [{ name: 'Berenice' }] },
  ]);
  assert.deepEqual(map.get('e1'), ['Nives', 'Ottone']);
  assert.deepEqual(map.get('e2'), ['Berenice']);
  assert.equal(map.get('missing'), undefined);
});
