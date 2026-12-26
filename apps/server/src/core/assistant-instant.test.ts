import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capabilitiesAnswer, matchInstant } from './assistant-instant.ts';

void test('matchInstant matches every table row with multiple spellings', () => {
  const cases: Array<{ sentences: string[]; path: string; args: Record<string, unknown> }> = [
    {
      sentences: ['alza il volume', 'alza volume'],
      path: 'audio.stepVolume',
      args: { direction: 'up' },
    },
    {
      sentences: ['abbassa il volume', 'abbassa volume'],
      path: 'audio.stepVolume',
      args: { direction: 'down' },
    },
    {
      sentences: ['volume al 30', 'metti il volume a 30', 'volume 30 per cento'],
      path: 'audio.setVolume',
      args: { value: 0.3 },
    },
    {
      sentences: ['volume al 100%', 'imposta il volume a 100'],
      path: 'audio.setVolume',
      args: { value: 1 },
    },
    {
      sentences: ['silenzia', 'muta', "togli l'audio", "riattiva l'audio"],
      path: 'audio.toggleMute',
      args: {},
    },
    {
      sentences: ['muta il microfono', 'silenzia il microfono'],
      path: 'audio.toggleMicMute',
      args: {},
    },
    {
      sentences: ['pausa', 'metti in pausa', 'riprendi', 'play', 'riproduci'],
      path: 'media.playPause',
      args: {},
    },
    {
      sentences: ['avanti', 'prossima', 'prossima canzone', 'prossima traccia', 'salta'],
      path: 'media.next',
      args: {},
    },
    {
      sentences: ['indietro', 'precedente', 'canzone precedente'],
      path: 'media.previous',
      args: {},
    },
    {
      sentences: ['blocca lo schermo', 'blocca il pc', 'blocca il computer', 'lock'],
      path: 'system.lock',
      args: {},
    },
    {
      sentences: ['accendi la luce', 'accendi le luci'],
      path: 'hue.setPower',
      args: { on: true },
    },
    {
      sentences: ['spegni la luce', 'spegni le luci'],
      path: 'hue.setPower',
      args: { on: false },
    },
    {
      sentences: ['luce al 50', 'luminosità al 50', 'luce al 50 per cento'],
      path: 'hue.setBrightness',
      args: { percent: 50 },
    },
  ];

  for (const row of cases) {
    for (const sentence of row.sentences) {
      const matched = matchInstant(sentence);
      assert.ok(matched, `Expected match for: ${sentence}`);
      assert.equal(matched.path, row.path, `Path mismatch for: ${sentence}`);
      assert.deepEqual(matched.args, row.args, `Args mismatch for: ${sentence}`);
      const okReply = matched.reply(true);
      const failReply = matched.reply(false);
      assert.equal(typeof okReply, 'string');
      assert.ok(okReply.length > 0);
      assert.equal(okReply.includes('\u2014'), false);
      assert.equal(typeof failReply, 'string');
      assert.ok(failReply.length > 0);
    }
  }
});

void test('matchInstant normalizes case, accents, punctuation, spaces, apostrophes and prefixes', () => {
  const cases: Array<{ sentence: string; path: string; args: Record<string, unknown> }> = [
    { sentence: 'ALZA IL VOLUME', path: 'audio.stepVolume', args: { direction: 'up' } },
    { sentence: 'luminosità al 50', path: 'hue.setBrightness', args: { percent: 50 } },
    { sentence: 'pausa!', path: 'media.playPause', args: {} },
    { sentence: 'blocca lo schermo.', path: 'system.lock', args: {} },
    { sentence: 'prossima?', path: 'media.next', args: {} },
    { sentence: 'alza   il  volume', path: 'audio.stepVolume', args: { direction: 'up' } },
    { sentence: 'Hub, alza il volume', path: 'audio.stepVolume', args: { direction: 'up' } },
    { sentence: 'per favore metti in pausa', path: 'media.playPause', args: {} },
    { sentence: 'ok, spegni la luce', path: 'hue.setPower', args: { on: false } },
    { sentence: 'togli l\u2019audio', path: 'audio.toggleMute', args: {} },
  ];

  for (const entry of cases) {
    const matched = matchInstant(entry.sentence);
    assert.ok(matched, `Expected normalized match for: ${entry.sentence}`);
    assert.equal(matched.path, entry.path);
    assert.deepEqual(matched.args, entry.args);
  }
});

void test('matchInstant returns undefined for negative and out-of-scope sentences', () => {
  const negatives = [
    'alza il volume e metti una canzone',
    "alza il volume di un po'",
    'volume al 150',
    'volume a 0',
    'spegni il pc',
    'spegni la luce in cucina',
    'pausa il timer',
    'salta la riunione di domani',
    'il volume è alto?',
    '',
    '   ',
    'luce al 0',
    'luce al 101',
  ];

  for (const sentence of negatives) {
    assert.equal(matchInstant(sentence), undefined, `Expected no match for: ${JSON.stringify(sentence)}`);
  }
});

void test('capabilitiesAnswer names only the open modules, and only for a question about what Hub can do', () => {
  const open = new Set(['calendar', 'audio']);
  for (const text of ['Cosa sai fare?', 'che cosa puoi fare per me', 'Hub, come puoi aiutarmi?']) {
    const answer = capabilitiesAnswer(text, open);
    assert.match(answer?.text ?? '', /in programma/, text);
    assert.match(answer?.text ?? '', /volume/, text);
    assert.doesNotMatch(answer?.text ?? '', /posta|post-it/, text);
    assert.deepEqual(answer?.followUp.split('\n'), ['Cosa ho domani?', 'Alza il volume']);
  }
  assert.equal(capabilitiesAnswer('Cosa puoi fare domani?', open), undefined);
  assert.equal(capabilitiesAnswer('Cosa sai fare?', new Set()), undefined);
});
