import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUTTON_SIZES, ICON_BUTTON_SIZES } from './button-styles.ts';

void test('every button size keeps the 44 px touch target on the phone', () => {
  for (const size of Object.values(BUTTON_SIZES)) assert.match(size, /(^| )(max-md:)?min-h-touch( |$)/);
  for (const size of Object.values(ICON_BUTTON_SIZES)) assert.match(size, /(^| )(max-md:)?size-touch( |$)/);
});
