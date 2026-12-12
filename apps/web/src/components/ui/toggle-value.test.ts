import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toggleValue } from './toggle-value.ts';

void test('toggleValue adds and removes a pressed id in option order', () => {
  const order = [1, 2, 3, 4];
  assert.deepEqual(toggleValue(order, [3], 1), [1, 3]);
  assert.deepEqual(toggleValue(order, [1, 3], 3), [1]);
  assert.deepEqual(toggleValue(order, [], 4), [4]);
  assert.deepEqual(toggleValue(['on'], ['on'], 'on'), []);
});
