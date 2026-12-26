import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rebase, rebaseNames, withoutSecrets, withTypedSecrets } from './config-draft.ts';

void test('a waiting edit keeps its own fields and takes what changed on the server', () => {
  const base = { a: 1, b: 1, c: 1, list: ['x'] };
  const edited = { a: 2, b: 2, c: 1, list: ['x'], extra: 'mio' };
  const current = { a: 1, b: 9, c: 9, list: ['x'] };
  // `b` changed on both sides: the server's wins, a waiting edit never overwrites it unseen.
  assert.deepEqual(rebase(base, edited, current), { a: 2, b: 9, c: 9, list: ['x'], extra: 'mio' });
  assert.deepEqual(rebase({ a: 1 }, {}, { a: 1 }), {});
});

void test('a list of names applies what was added and removed to the list of now', () => {
  assert.deepEqual(rebaseNames(['a', 'b'], ['b', 'c'], ['a', 'b', 'd']), ['b', 'd', 'c']);
});

const schema = {
  type: 'object',
  properties: {
    key: { type: 'string', secret: true },
    name: { type: 'string' },
    rows: {
      type: 'array',
      items: { type: 'object', properties: { token: { anyOf: [{ type: 'string', secret: true }] } } },
    },
    map: { type: 'object', additionalProperties: { type: 'string', secret: true } },
  },
};
const stored = { key: { set: true }, name: 'a', rows: [{ token: { set: true } }, {}], map: { one: { set: true } } };
const typed = {
  key: 'segreto',
  name: 'b',
  rows: [{ token: { set: true } }, { token: 'nuovo' }],
  map: { one: { set: true }, two: 'altro' },
};

void test('a typed secret never reaches what is kept, and stays on the page that typed it', () => {
  const kept = withoutSecrets(schema, typed, stored);
  assert.doesNotMatch(JSON.stringify(kept), /segreto|nuovo|altro/);
  assert.deepEqual(kept, {
    key: { set: true },
    name: 'b',
    rows: [{ token: { set: true } }, {}],
    map: { one: { set: true } },
  });
  assert.deepEqual(withTypedSecrets(schema, kept, typed), typed);
});
