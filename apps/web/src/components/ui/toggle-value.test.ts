import type { TogglePillOption } from './toggle-pills.tsx';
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

// Checked by tsc, not at run time: a label that is not a string needs a name.
export const namedCount: TogglePillOption<string> = { id: 'a', label: 3, name: 'Tre' };
// @ts-expect-error a non-string label without a name is refused
export const unnamedCount: TogglePillOption<string> = { id: 'a', label: 3 };
