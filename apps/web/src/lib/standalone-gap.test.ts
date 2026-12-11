import { test } from 'node:test';
import assert from 'node:assert/strict';
import { standaloneGap } from './standalone-gap.ts';

void test('standaloneGap covers only the iOS home-screen band', () => {
  assert.equal(standaloneGap(true, 844, 797), 47);
  assert.equal(standaloneGap(false, 844, 797), 0);
  assert.equal(standaloneGap(true, 844, 844), 0);
  assert.equal(standaloneGap(true, 844, 500), 0);
});
