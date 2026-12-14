import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyboardInset } from './keyboard-inset.ts';

void test('keyboardInset is the band under the visible area, never negative', () => {
  assert.equal(keyboardInset(844, 844, 0), 0);
  assert.equal(keyboardInset(844, 508, 0), 336);
  assert.equal(keyboardInset(844, 508, 120), 216);
  assert.equal(keyboardInset(844, 900, 0), 0);
});
