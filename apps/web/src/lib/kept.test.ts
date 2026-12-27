import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isKept, keptEntries, keyPath, keyPrefixes } from './kept.ts';

const entries = keptEntries([
  { name: 'calendar', keeps: { range: true, people: true } },
  { name: 'music', keeps: { playlist: true } },
  { name: 'lavoro', keeps: { 'list.page': (data) => data === 'plain' } },
  { name: 'relazioni' },
]);

const kept = (key: readonly unknown[], data: unknown = {}) => isKept(entries, key, data);

void test('reads the path of tRPC keys, module keys and hand-written keys', () => {
  assert.deepEqual(keyPath([['calendar', 'range'], { input: { from: 'a' } }]), ['calendar', 'range']);
  assert.deepEqual(keyPath([['music'], ['playlist'], { input: { id: '1' } }]), ['music', 'playlist']);
  assert.deepEqual(keyPath(['lavoro', 'list', 'page', { segment: 'review' }]), ['lavoro', 'list', 'page']);
});

void test('keeps only what is listed', () => {
  assert.equal(kept([['calendar', 'range'], { type: 'query' }]), true);
  assert.equal(kept([['modules', 'enabled'], { type: 'query' }]), true);
  assert.equal(kept([['music'], ['playlist'], { type: 'query' }]), true);
  for (const key of [
    [['calendar', 'contacts']],
    [['calendar', 'withPeople']],
    [['calendar', 'brief', 'latest']],
    [['relazioni'], ['list']],
    [['mail'], ['inbox']],
    [['assistant', 'conversation']],
    [['pairing', 'session']],
    [['music'], ['playlists']],
    ['palette-records', 'calendar', 'range'],
    ['note-record', 'calendar', 'range'],
    ['lavoro', 'mail-threads'],
    ['constructor'],
    [],
  ])
    assert.equal(kept(key), false, JSON.stringify(key));
});

void test('a module entry can refuse an answer by what it holds, and cannot reach another module', () => {
  assert.equal(kept(['lavoro', 'list', 'page', {}], 'plain'), true);
  assert.equal(kept(['lavoro', 'list', 'page', {}], 'with a candidature'), false);
  assert.equal(
    isKept(keptEntries([{ name: 'music', keeps: { 'calendar.contacts': true } }]), [['calendar', 'contacts']], 1),
    false,
  );
});

void test('gives the three key shapes a path can start with', () => {
  assert.deepEqual(keyPrefixes('music.playlist'), [
    [['music', 'playlist']],
    [['music'], ['playlist']],
    ['music', 'playlist'],
  ]);
});
