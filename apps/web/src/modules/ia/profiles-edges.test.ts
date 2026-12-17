import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  makeProfileId,
  nextPresetName,
  parseIaConfig,
  pickFallbackProfile,
  serializeProfile,
  validateProfile,
  type CloudProfileDraft,
} from './profiles.ts';

function profile(overrides: Partial<CloudProfileDraft> = {}): CloudProfileDraft {
  return {
    id: 'p',
    name: 'P',
    url: 'https://a.test/v1',
    apiKey: 'k',
    model: 'm',
    perMinute: 30,
    reasoning: 'default',
    ...overrides,
  };
}

void test('parseIaConfig clamps perMinute and drops blank profiles', () => {
  const parsed = parseIaConfig({
    cloud: {
      profiles: [
        { id: 'zero', name: 'Zero', perMinute: 0 },
        { id: 'big', name: 'Big', perMinute: 99 },
        { id: 'frac', name: 'Frac', perMinute: 12.5 },
        { id: '   ', name: 'Blank Id' },
        { id: 'blank-name', name: '   ' },
      ],
    },
  });

  assert.equal(parsed.cloud.profiles.length, 3);
  assert.equal(parsed.cloud.profiles[0].perMinute, 1);
  assert.equal(parsed.cloud.profiles[1].perMinute, 40);
  assert.equal(parsed.cloud.profiles[2].perMinute, 30);
  assert.deepEqual(
    parsed.cloud.profiles.map((entry) => entry.id),
    ['zero', 'big', 'frac'],
  );
});

void test('parseIaConfig normalizes unknown reasoning and non-object cloud', () => {
  const parsed = parseIaConfig({ cloud: { profiles: [{ id: 'x', name: 'X', reasoning: 'ultra' }] } });
  assert.equal(parsed.cloud.profiles.length, 1);
  assert.equal(parsed.cloud.profiles[0].reasoning, 'default');

  const broken = parseIaConfig({ cloud: 'nope', active: '   ' });
  assert.equal(broken.cloud.mode, 'fallback');
  assert.equal(broken.cloud.active, '');
  assert.deepEqual(broken.cloud.profiles, []);
});

void test('nextPresetName keeps long names within the limit and matches case-insensitively', () => {
  const base = 'a'.repeat(40);
  const existing = [profile({ name: base })];
  const name = nextPresetName(base, existing);
  assert.ok(name.length <= 40);
  assert.ok(name.endsWith(' 2'));
  assert.equal(name, `${'a'.repeat(38)} 2`);

  assert.equal(nextPresetName('nvidia', [profile({ name: 'NVIDIA' })]), 'nvidia 2');
  assert.equal(nextPresetName('NVIDIA', [profile({ name: 'nvidia' })]), 'NVIDIA 2');
  assert.equal(nextPresetName('groq', [profile({ name: 'NVIDIA' })]), 'groq');
});

void test('makeProfileId falls back, dedupes and truncates', () => {
  assert.equal(makeProfileId('!!!', []), 'profilo');
  assert.equal(makeProfileId('!!!', [profile({ id: 'profilo' })]), 'profilo-2');

  const long = 'a'.repeat(60);
  const id = makeProfileId(long, []);
  assert.ok(id.length <= 40);
  assert.equal(id, 'a'.repeat(40));
});

void test('validateProfile checks url scheme, host and name length', () => {
  assert.deepEqual(validateProfile(profile({ url: 'http://x.test' })), { url: 'https' });
  assert.deepEqual(validateProfile(profile({ url: 'https://' })), { url: 'invalid' });
  assert.deepEqual(validateProfile(profile({ url: '' })), {});

  const exact = 'n'.repeat(40);
  assert.deepEqual(validateProfile(profile({ name: exact })), {});
  assert.deepEqual(validateProfile(profile({ name: `${exact}x` })), { name: 'too_long' });
});

void test('serializeProfile omits missing keys and trims strings', () => {
  const withoutKey = serializeProfile(profile({ apiKey: undefined, name: '  P  ', url: ' https://a.test/v1 ' }));
  assert.equal('apiKey' in withoutKey, false);
  assert.equal(withoutKey.name, 'P');
  assert.equal(withoutKey.url, 'https://a.test/v1');

  const trimmed = serializeProfile(profile({ apiKey: '  k  ' }));
  assert.equal(trimmed.apiKey, 'k');

  const secret = serializeProfile(profile({ apiKey: { set: true } }));
  assert.deepEqual(secret.apiKey, { set: true });
});

void test('pickFallbackProfile skips incomplete profiles and the active one', () => {
  assert.equal(
    pickFallbackProfile([profile({ id: 'a', apiKey: undefined }), profile({ id: 'b', apiKey: undefined })], 'a', null),
    undefined,
  );
  assert.equal(pickFallbackProfile([profile({ id: 'a' }), profile({ id: 'b' })], 'a', 'a')?.id, 'b');
  assert.equal(pickFallbackProfile([profile({ id: 'a' }), profile({ id: 'b' })], 'a', 'b')?.id, 'b');
  assert.equal(pickFallbackProfile([profile({ id: 'a' })], 'a', null), undefined);
});
