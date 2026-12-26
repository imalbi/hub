import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextGap, standaloneGap } from './standalone-gap.ts';

void test('standaloneGap covers only the iOS home-screen band', () => {
  assert.equal(standaloneGap(true, 844, 797), 47);
  assert.equal(standaloneGap(false, 844, 797), 0);
  assert.equal(standaloneGap(true, 844, 844), 0);
  assert.equal(standaloneGap(true, 844, 500), 0);
});

void test('the band stays while the keyboard changes the height, and is read again when the screen turns', () => {
  const seen = { gap: 47, width: 390 };
  assert.equal(nextGap(seen, 0, 390).gap, 47);
  assert.equal(nextGap(seen, 34, 390).gap, 34);
  assert.equal(nextGap(seen, 0, 844).gap, 0);
  assert.equal(nextGap({ gap: 0, width: 390 }, 47, 390).gap, 47);
});
