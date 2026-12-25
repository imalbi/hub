import { contrast, linear, parseHex, type Colors } from './contrast.ts';

export type Mode = 'dark' | 'light';

/** What a custom theme is made of: a tinted base, one accent hue and how hard the text reads against it. */
export type Seed = { baseHue: number; baseChroma: number; accentHue: number; contrast: number };

export const defaultSeed: Seed = { baseHue: 0, baseChroma: 0, accentHue: 190, contrast: 70 };

const hex2 = (channel: number) =>
  Math.round(Math.min(1, Math.max(0, channel)) * 255)
    .toString(16)
    .padStart(2, '0');

const encode = (c: number) => (c <= 0.003_130_8 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

// Björn Ottosson's OKLab matrices: https://bottosson.github.io/posts/oklab/
function oklchToRgb(l: number, c: number, h: number) {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const lp = (l + 0.396_337_777_4 * a + 0.215_803_757_3 * b) ** 3;
  const mp = (l - 0.105_561_345_8 * a - 0.063_854_172_8 * b) ** 3;
  const sp = (l - 0.089_484_177_5 * a - 1.291_485_548 * b) ** 3;
  return [
    4.076_741_662_1 * lp - 3.307_711_591_3 * mp + 0.230_969_929_2 * sp,
    -1.268_438_004_6 * lp + 2.609_757_401_1 * mp - 0.341_319_396_5 * sp,
    -0.004_196_086_3 * lp - 0.703_418_614_7 * mp + 1.707_614_701 * sp,
  ].map(encode);
}

const inGamut = (rgb: number[]) => rgb.every((channel) => channel >= -0.0005 && channel <= 1.0005);

/** `#rrggbb` for an OKLCH color; chroma steps down until it fits sRGB, so a hue never clips into another one. */
export function oklchHex(l: number, c: number, h: number) {
  let chroma = c;
  let rgb = oklchToRgb(l, chroma, h);
  while (!inGamut(rgb) && chroma > 0) {
    chroma = Math.max(0, chroma - 0.004);
    rgb = oklchToRgb(l, chroma, h);
  }
  return `#${rgb.map(hex2).join('')}`;
}

/** The OKLCH hue of a `#rrggbb`; null for a grey, which has none, and for anything that is not a color. */
export function hueOf(hex: string) {
  const rgb = parseHex(hex);
  if (!rgb) return null;
  const [r, g, b] = [linear(rgb[0]), linear(rgb[1]), linear(rgb[2])];
  const l = Math.cbrt(0.412_221_470_8 * r + 0.536_332_536_3 * g + 0.051_445_992_9 * b);
  const m = Math.cbrt(0.211_903_498_2 * r + 0.680_699_545_1 * g + 0.107_396_956_6 * b);
  const s = Math.cbrt(0.088_302_461_9 * r + 0.281_718_837_6 * g + 0.629_978_700_5 * b);
  const x = 1.977_998_495_1 * l - 2.428_592_205 * m + 0.450_593_709_9 * s;
  const y = 0.025_904_037_1 * l + 0.782_771_766_2 * m - 0.808_675_766 * s;
  if (Math.hypot(x, y) < 0.03) return null;
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** The seed of a theme made from one colour: it tints the base and gives the accent. */
export function seedFromHue(hue: number): Seed {
  return { baseHue: hue, baseChroma: 0.022, accentHue: hue, contrast: 70 };
}

const lerp = (from: number, to: number, t: number) => from + (to - from) * t;

/** The 12 roles of a theme from its seed. Success and danger keep their hues; the rest follows the seed. */
export function deriveColors(mode: Mode, { baseHue: h, baseChroma: c, accentHue, contrast: level }: Seed): Colors {
  const k = Math.min(100, Math.max(0, level)) / 100;
  const dark = mode === 'dark';
  const tone = dark
    ? {
        bg: 0.13,
        surface: 0.18,
        raised: 0.23,
        muted: 0.27,
        fg: lerp(0.62, 0.97, k),
        mfg: lerp(0.5, 0.78, k),
        accent: 0.78,
      }
    : {
        bg: 0.94,
        surface: 0.99,
        raised: 0.95,
        muted: 0.9,
        fg: lerp(0.6, 0.16, k),
        mfg: lerp(0.62, 0.4, k),
        accent: 0.52,
      };
  const foreground = oklchHex(tone.fg, Math.min(c, 0.012), h);
  return {
    background: oklchHex(tone.bg, c * 0.8, h),
    foreground,
    surface: oklchHex(tone.surface, c, h),
    surfaceRaised: oklchHex(tone.raised, c * 1.1, h),
    muted: oklchHex(tone.muted, c * 1.2, h),
    mutedForeground: oklchHex(tone.mfg, c * 1.4, h),
    border: `${foreground}1a`,
    primary: foreground,
    primaryForeground: oklchHex(dark ? tone.bg : tone.surface, dark ? c * 0.8 : c, h),
    accent: oklchHex(tone.accent, 0.13, accentHue),
    success: dark ? oklchHex(0.75, 0.12, 155) : oklchHex(0.5, 0.13, 155),
    danger: dark ? oklchHex(0.68, 0.17, 25) : oklchHex(0.5, 0.17, 25),
  };
}

/** The weakest text pair on the three grounds text sits on: the page, a panel and an inner panel. */
export function textRatio({ foreground, background, surface, muted }: Colors) {
  return Math.min(contrast(foreground, background), contrast(foreground, surface), contrast(foreground, muted));
}

/** The closest seed to each built-in theme, so duplicating one starts from something that looks like it. */
export const builtInSeeds: Record<string, { mode: Mode; seed: Seed }> = {
  ink: { mode: 'dark', seed: defaultSeed },
  paper: { mode: 'light', seed: defaultSeed },
  moss: { mode: 'dark', seed: { baseHue: 150, baseChroma: 0.016, accentHue: 145, contrast: 70 } },
  stone: { mode: 'light', seed: { baseHue: 240, baseChroma: 0.012, accentHue: 35, contrast: 70 } },
  night: { mode: 'dark', seed: { baseHue: 265, baseChroma: 0.022, accentHue: 75, contrast: 70 } },
  ember: { mode: 'dark', seed: { baseHue: 45, baseChroma: 0.018, accentHue: 35, contrast: 70 } },
  lagoon: { mode: 'dark', seed: { baseHue: 200, baseChroma: 0.016, accentHue: 350, contrast: 70 } },
};
