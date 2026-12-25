import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultSeed, deriveColors, seedFromHue } from './derive.ts';
import { hueOfTheme, isHandMade, valuesFor } from './editor-state.ts';

const made = valuesFor('dark', 145);

void test('one colour and a mode make the whole theme, with nothing set by hand', () => {
  assert.deepEqual(made, {
    mode: 'dark',
    seed: seedFromHue(145),
    colors: deriveColors('dark', seedFromHue(145)),
    manual: [],
  });
  assert.equal(isHandMade(made), false);
  assert.equal(hueOfTheme(made), 145);
});

void test('a theme with no seed, roles by hand or a seed that says more than one colour is hand made', () => {
  assert.equal(isHandMade({ mode: 'dark', colors: made.colors }), true);
  assert.equal(isHandMade({ ...made, manual: ['accent'] }), true);
  for (const patch of [{ baseHue: 265 }, { baseChroma: 0 }, { contrast: 100 }])
    assert.equal(isHandMade({ ...made, seed: { ...seedFromHue(145), ...patch } }), true, JSON.stringify(patch));
});

void test('the colour of a theme is its accent: from the seed, or read from the accent set by hand', () => {
  const colors = deriveColors('light', defaultSeed);
  assert.equal(hueOfTheme({ mode: 'light', colors, seed: defaultSeed, manual: [] }), 190);
  const red = { ...made, colors: { ...made.colors, accent: '#ff0000' } };
  assert.equal(hueOfTheme({ ...red, manual: ['accent'] }), 29);
  assert.equal(hueOfTheme({ mode: 'dark', colors: red.colors }), 29);
  // A grey accent has no hue: the maker starts from the default one.
  assert.equal(hueOfTheme({ mode: 'dark', colors: { ...made.colors, accent: '#888888' } }), defaultSeed.accentHue);
});
