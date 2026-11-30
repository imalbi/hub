import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkVoiceDigest, voiceDownloads } from './voice-models.ts';
void test('voice downloads pin all official models and reject changed content before extraction', () => {
  assert.equal(voiceDownloads.length, 3);
  for (const model of voiceDownloads) {
    assert.equal(new URL(model.url).hostname, 'github.com');
    assert.match(model.sha256, /^[a-f0-9]{64}$/);
    assert.doesNotThrow(() => checkVoiceDigest(model.sha256, model.sha256));
    assert.throws(() => checkVoiceDigest('0'.repeat(64), model.sha256), /checksum/);
  }
});
