import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coreConfigSchema } from './config-schema.ts';
import { selectWakeKeyword } from './voice-keywords.ts';

void test('wake remains opt-in and defaults to Hey Mycroft with bounded sensitivity', () => {
  const voice = { enabled: true, modelDir: '/tmp/voice-fixture', input: 'fixture' };
  assert.equal(coreConfigSchema.parse({ voice }).voice?.wake, undefined);
  const wake = { enabled: true, modelDir: '/tmp/wake-fixture' };
  assert.deepEqual(coreConfigSchema.parse({ voice: { ...voice, wake } }).voice?.wake, {
    ...wake,
    phrase: 'Hey Mycroft',
    threshold: 0.25,
  });
  for (const threshold of [-1, 1.1, NaN])
    assert.throws(() => coreConfigSchema.parse({ voice: { ...voice, wake: { ...wake, threshold } } }));
});
void test('only the configured phrase uses its upstream tokens; other keywords and overrides are refused', () => {
  const vocabulary = '▁HEY 1\n▁MY 2\nCROFT 3\n▁OTHER 4\n';
  const source = '▁OTHER @OTHER\n▁HEY ▁MY CROFT @HEY_MYCROFT\n▁HEY ▁MY CROFT @HeyMycroft\n';
  assert.equal(selectWakeKeyword(source, 'Hey Mycroft', vocabulary), '▁HEY ▁MY CROFT @wake\n');
  assert.throws(() => selectWakeKeyword(source, 'missing phrase', vocabulary));
  assert.throws(() => selectWakeKeyword('UNKNOWN @HeyMycroft', 'Hey Mycroft', vocabulary));
  assert.throws(() => selectWakeKeyword('▁HEY :99 #0 @HeyMycroft', 'Hey Mycroft', vocabulary));
  assert.throws(() => selectWakeKeyword('x'.repeat(65537), 'Hey Mycroft', vocabulary));
});
