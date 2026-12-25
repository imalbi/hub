import { defaultSeed, deriveColors, hueOf, seedFromHue, type Mode } from './derive.ts';
import type { ThemeValues } from './themes.ts';

/** Everything the maker saves: one colour and dark or light. */
export function valuesFor(mode: Mode, hue: number): ThemeValues {
  const seed = seedFromHue(hue);
  return { mode, colors: deriveColors(mode, seed), seed, manual: [] };
}

/** The colour of a theme is its accent; a seed still knows it exactly unless the accent was set by hand. */
export function hueOfTheme({ colors, seed, manual }: ThemeValues) {
  if (seed && !manual?.includes('accent')) return seed.accentHue;
  return Math.round(hueOf(colors.accent) ?? defaultSeed.accentHue);
}

/** Saved with more than one colour and a mode can give back: the maker leaves it alone until the colour moves. */
export function isHandMade({ seed, manual }: ThemeValues) {
  if (!seed || (manual?.length ?? 0) > 0) return true;
  const plain = seedFromHue(seed.accentHue);
  return seed.baseHue !== plain.baseHue || seed.baseChroma !== plain.baseChroma || seed.contrast !== plain.contrast;
}
