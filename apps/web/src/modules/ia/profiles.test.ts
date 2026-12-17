import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isLocalDirty,
  isProfileComplete,
  isProfileDirty,
  localDraftFromConfig,
  makeProfileId,
  missingProfileParts,
  nextPresetName,
  parseIaConfig,
  pickFallbackProfile,
  serializeIaConfig,
  validateLocal,
  validateProfile,
  type CloudProfileDraft,
} from './profiles.ts';

const nvidia: CloudProfileDraft = {
  id: 'nvidia',
  name: 'NVIDIA',
  url: 'https://integrate.api.nvidia.com/v1',
  apiKey: { set: true },
  model: 'meta/llama-3.3-70b-instruct',
  perMinute: 30,
  reasoning: 'low',
};

const groqIncomplete: CloudProfileDraft = {
  id: 'groq',
  name: 'Groq',
  url: 'https://api.groq.com/openai/v1',
  apiKey: undefined,
  model: '',
  perMinute: 30,
  reasoning: 'default',
};

void test('parseIaConfig fills defaults and normalizes profiles', () => {
  const parsed = parseIaConfig({
    model: 'local:test',
    numCtx: 8192,
    parallel: 2,
    cloud: {
      mode: 'preferred',
      active: 'nvidia',
      profiles: [
        {
          id: 'nvidia',
          name: 'NVIDIA',
          url: 'https://integrate.api.nvidia.com/v1',
          apiKey: { set: true },
          model: 'meta/llama-3.3-70b-instruct',
          perMinute: 99,
          reasoning: 'unknown-level',
        },
        { id: '', name: 'Ignored' },
      ],
    },
  });

  assert.equal(parsed.model, 'local:test');
  assert.equal(parsed.numCtx, 8192);
  assert.equal(parsed.parallel, 2);
  assert.equal(parsed.cloud.mode, 'preferred');
  assert.equal(parsed.cloud.active, 'nvidia');
  assert.equal(parsed.cloud.profiles.length, 1);
  assert.equal(parsed.cloud.profiles[0]?.perMinute, 40);
  assert.equal(parsed.cloud.profiles[0]?.reasoning, 'default');
  assert.deepEqual(parsed.cloud.profiles[0]?.apiKey, { set: true });
});

void test('completeness and missing parts detect key, model and url', () => {
  assert.equal(isProfileComplete(nvidia), true);
  assert.deepEqual(missingProfileParts(nvidia), []);

  assert.equal(isProfileComplete(groqIncomplete), false);
  assert.deepEqual(missingProfileParts(groqIncomplete), ['apiKey', 'model']);

  assert.equal(isProfileComplete({ ...groqIncomplete, apiKey: '   ', model: 'llama' }), false);
  assert.deepEqual(missingProfileParts({ ...groqIncomplete, apiKey: 'sk-1', model: 'llama', url: '' }), ['url']);
});

void test('validateProfile enforces non-empty name <= 40 chars and https URL', () => {
  assert.deepEqual(validateProfile(nvidia), {});
  assert.deepEqual(validateProfile({ ...nvidia, url: '' }), {});
  assert.deepEqual(validateProfile({ ...nvidia, name: '   ' }), { name: 'empty' });
  assert.deepEqual(validateProfile({ ...nvidia, name: 'a'.repeat(41) }), { name: 'too_long' });
  assert.deepEqual(validateProfile({ ...nvidia, url: 'integrate.api.nvidia.com/v1' }), { url: 'https' });
  assert.deepEqual(validateProfile({ ...nvidia, url: 'https://' }), { url: 'invalid' });
});

void test('validateLocal checks model, numCtx >= 1024 and parallel 1..4', () => {
  const valid = { model: 'local:qwen', numCtx: '16384', parallel: '1' };
  assert.deepEqual(validateLocal(valid), {});
  assert.deepEqual(validateLocal({ model: '', numCtx: '512', parallel: '5' }), {
    model: 'empty',
    numCtx: 'invalid',
    parallel: 'invalid',
  });
  assert.deepEqual(validateLocal({ model: 'm', numCtx: '1024.5', parallel: '0' }), {
    numCtx: 'invalid',
    parallel: 'invalid',
  });
});

void test('isProfileDirty and isLocalDirty compare draft against saved values', () => {
  assert.equal(isProfileDirty(nvidia, { ...nvidia }), false);
  assert.equal(isProfileDirty(nvidia, { ...nvidia, apiKey: '' }), true);
  assert.equal(isProfileDirty(nvidia, { ...nvidia, perMinute: 25 }), true);

  const config = parseIaConfig({});
  const local = localDraftFromConfig(config);
  assert.equal(isLocalDirty(config, local), false);
  assert.equal(isLocalDirty(config, { ...local, parallel: '2' }), true);
});

void test('nextPresetName and makeProfileId generate unique bounded names and ids', () => {
  assert.equal(nextPresetName('Groq', [nvidia]), 'Groq');
  assert.equal(nextPresetName('Groq', [nvidia, groqIncomplete]), 'Groq 2');
  assert.equal(
    nextPresetName('Groq', [nvidia, groqIncomplete, { ...groqIncomplete, id: 'groq-2', name: 'Groq 2' }]),
    'Groq 3',
  );

  assert.equal(makeProfileId('Groq 2', [nvidia, groqIncomplete]), 'groq-2');
  assert.equal(makeProfileId('Groq', [nvidia, groqIncomplete]), 'groq-2');
  assert.equal(makeProfileId('---', []), 'profilo');
  assert.ok(makeProfileId('a'.repeat(50), [{ ...nvidia, id: 'a'.repeat(40) }]).length <= 40);
});

void test('pickFallbackProfile prefers the previously active complete profile', () => {
  const gemini: CloudProfileDraft = {
    ...nvidia,
    id: 'gemini',
    name: 'Gemini',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/',
  };
  const list = [gemini, groqIncomplete, nvidia];
  assert.equal(pickFallbackProfile(list, 'groq', 'nvidia')?.id, 'nvidia');
  assert.equal(pickFallbackProfile(list, 'groq', null)?.id, 'gemini');
  assert.equal(pickFallbackProfile([groqIncomplete], 'groq', 'nvidia'), undefined);
});

void test('serializeIaConfig preserves secret markers and trims edited strings', () => {
  const config = parseIaConfig({
    model: 'local:test',
    numCtx: 16384,
    parallel: 1,
    cloud: { mode: 'fallback', active: 'nvidia', profiles: [nvidia, groqIncomplete] },
  });
  const payload = serializeIaConfig(config, {
    cloud: {
      mode: 'preferred',
      active: 'nvidia',
      profiles: [{ ...nvidia, name: '  NVIDIA Custom  ' }, groqIncomplete],
    },
  });
  assert.deepEqual(payload, {
    model: 'local:test',
    numCtx: 16384,
    parallel: 1,
    cloud: {
      mode: 'preferred',
      active: 'nvidia',
      profiles: [
        {
          id: 'nvidia',
          name: 'NVIDIA Custom',
          url: 'https://integrate.api.nvidia.com/v1',
          apiKey: { set: true },
          model: 'meta/llama-3.3-70b-instruct',
          perMinute: 30,
          reasoning: 'low',
        },
        {
          id: 'groq',
          name: 'Groq',
          url: 'https://api.groq.com/openai/v1',
          model: '',
          perMinute: 30,
          reasoning: 'default',
        },
      ],
    },
  });
});
