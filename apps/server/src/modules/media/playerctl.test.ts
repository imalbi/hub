import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMediaState } from './playerctl.ts';
import { parsePosition, youtubeArtwork } from './playerctl.ts';

void test('position accepts non-negative seconds and rejects invalid results', () => {
  assert.equal(parsePosition({ stdout: '12.5\n', stderr: '', code: 0 }), 12500);
  for (const stdout of ['', '-1', 'Infinity', 'bad'])
    assert.equal(parsePosition({ stdout, stderr: '', code: 0 }), null);
  assert.equal(parsePosition({ stdout: '1', stderr: '', code: 1 }), null);
});

void test('only a validated YouTube Music watch URL yields artwork', () => {
  assert.equal(
    youtubeArtwork('https://music.youtube.com/watch?v=abcdefghijk'),
    'https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg',
  );
  for (const url of ['', 'https://example.com/watch?v=abcdefghijk', 'https://music.youtube.com/watch?v=bad'])
    assert.equal(youtubeArtwork(url), null);
});

void test('parses a playing track', () => {
  assert.deepEqual(parseMediaState({ stdout: 'Playing\tSome Artist\tSome Title\n', stderr: '', code: 0 }), {
    playerName: null,
    status: 'Playing',
    artist: 'Some Artist',
    title: 'Some Title',
    lengthMs: null,
    artKey: null,
  });
});

void test('parses a paused track and keeps tabs inside the title', () => {
  assert.deepEqual(parseMediaState({ stdout: 'Paused\tArtist\tPart 1\tPart 2\n', stderr: '', code: 0 }), {
    playerName: null,
    status: 'Paused',
    artist: 'Artist',
    title: 'Part 1\tPart 2',
    lengthMs: null,
    artKey: null,
  });
});

void test('no running player is null, not an error', () => {
  assert.equal(parseMediaState({ stdout: '', stderr: 'No players found\n', code: 1 }), null);
});

void test('extended metadata keeps tabs in titles and exposes only a short artwork key and milliseconds', () => {
  const url = 'https://example.com/cover.png';
  const state = parseMediaState({
    stdout: `Playing\tArtist\tPart 1\tPart 2\t${url}\t213000000\n`,
    stderr: '',
    code: 0,
  });
  assert.equal(state?.title, 'Part 1\tPart 2');
  assert.equal(state?.lengthMs, 213000);
  assert.match(state?.artKey ?? '', /^[a-f0-9]{16}$/);
  assert.equal(JSON.stringify(state).includes(url), false);
});

void test('empty art and invalid lengths remain null without losing a valid track', () => {
  for (const length of ['', '-12', 'Infinity', 'not-a-number']) {
    const state = parseMediaState({ stdout: `Paused\tArtist\tTitle\t\t${length}\n`, stderr: '', code: 0 });
    assert.equal(state?.title, 'Title');
    assert.equal(state?.lengthMs, null);
    assert.equal(state?.artKey, null);
  }
});

void test('metadata exposes the selected player name without consuming title tabs', () => {
  for (const playerName of ['chromium.instance123', 'firefox', 'brave', 'mpv', 'spotify']) {
    const state = parseMediaState({
      stdout: `${playerName}\tPlaying\tArtist\tPart 1\tPart 2\t\t213000000\n`,
      stderr: '',
      code: 0,
    });
    assert.equal(state?.playerName, playerName);
    assert.equal(state?.title, 'Part 1\tPart 2');
  }
});
