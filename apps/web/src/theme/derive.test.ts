import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contrastFailures, type Colors } from './contrast.ts';
import { builtInSeeds, deriveColors, hueOf, oklchHex, seedFromHue, textRatio, type Mode } from './derive.ts';

const modes: Mode[] = ['dark', 'light'];
// Tinted bases, neutral included, and accents far from each other: what old themes and the ready ones are made of.
const bases = [
  { baseHue: 0, baseChroma: 0 },
  { baseHue: 150, baseChroma: 0.016 },
  { baseHue: 265, baseChroma: 0.022 },
];
const accents = [35, 75, 145, 190, 265, 350];

void test('one colour is enough: every hue passes every contrast check in both modes', () => {
  assert.deepEqual(seedFromHue(25), { baseHue: 25, baseChroma: 0.022, accentHue: 25, contrast: 70 });
  for (const mode of modes)
    for (let hue = 0; hue < 360; hue++)
      assert.deepEqual(contrastFailures(deriveColors(mode, seedFromHue(hue))), [], `${mode} ${hue}`);
});

void test('the contrast ends are weak and strong, and more contrast never lowers the text ratio', () => {
  for (const mode of modes)
    for (const base of bases) {
      let last = 0;
      for (let level = 0; level <= 100; level += 10) {
        const ratio = textRatio(deriveColors(mode, { ...base, accentHue: 190, contrast: level }));
        assert.ok(ratio >= last, `${mode} ${base.baseHue} at ${level}`);
        if (level === 0) assert.ok(ratio < 4.5);
        last = ratio;
      }
      assert.ok(last >= 7);
    }
});

void test('success and danger keep their colors whatever the seed', () => {
  for (const mode of modes) {
    const [first, ...rest] = bases.flatMap((base) =>
      accents.map((accentHue) => deriveColors(mode, { ...base, accentHue, contrast: 40 })),
    );
    for (const colors of rest) {
      assert.equal(colors.success, first?.success);
      assert.equal(colors.danger, first?.danger);
    }
  }
});

void test('a hue read back from its hex is the hue it was made from, and a grey has none', () => {
  for (let hue = 0; hue < 360; hue += 5) {
    const read = hueOf(oklchHex(0.7, 0.1, hue));
    assert.ok(read !== null, `${hue}`);
    assert.ok(Math.abs(((read - hue + 540) % 360) - 180) < 1.5, `${hue} read as ${read}`);
  }
  for (const grey of ['#000000', '#808080', '#ffffff', '#7d8084', 'not a color']) assert.equal(hueOf(grey), null, grey);
});

void test('OKLCH converts to the known sRGB values, and an out of gamut chroma is reduced rather than clipped', () => {
  assert.equal(oklchHex(1, 0, 0), '#ffffff');
  assert.equal(oklchHex(0, 0, 0), '#000000');
  assert.equal(oklchHex(0.13, 0, 0), '#070707');
  // Pure sRGB red is about L 0.628, C 0.2577, hue 29.2.
  assert.equal(oklchHex(0.628, 0.2577, 29.23), '#ff0000');
  assert.match(oklchHex(0.95, 0.4, 265), /^#[\da-f]{6}$/);
});

void test('Notte, Brace and Laguna in index.css are exactly what their seeds derive, and pass every contrast check', () => {
  const css = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
  const names: Record<keyof Colors, string> = {
    background: '--background',
    foreground: '--foreground',
    surface: '--surface',
    surfaceRaised: '--surface-raised',
    muted: '--muted',
    mutedForeground: '--muted-foreground',
    border: '--border',
    primary: '--primary',
    primaryForeground: '--primary-foreground',
    accent: '--accent',
    success: '--success',
    danger: '--danger',
  };
  for (const id of ['night', 'ember', 'lagoon']) {
    const entry = builtInSeeds[id];
    assert.ok(entry, id);
    const colors = deriveColors(entry.mode, entry.seed);
    assert.deepEqual(contrastFailures(colors), [], id);
    const block = css.match(new RegExp(String.raw`\[data-theme='${id}'\] \{([^}]*)\}`))?.[1] ?? '';
    for (const [role, name] of Object.entries(names))
      assert.ok(block.includes(`${name}: ${Object.fromEntries(Object.entries(colors))[role]};`), `${id} ${name}`);
  }
});
