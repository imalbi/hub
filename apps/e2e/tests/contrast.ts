import type { Locator, Page } from '@playwright/test';

export function contrastRatio(locator: Locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    const canvas = document.createElement('canvas');
    canvas.width = 2;
    canvas.height = 1;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No canvas');
    const ancestors: Element[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) ancestors.push(node);
    // A transparent or mid-transition button still sits on its panel; transparent pixels are not black.
    for (const ancestor of ancestors.toReversed()) {
      context.fillStyle = getComputedStyle(ancestor).backgroundColor;
      context.fillRect(0, 0, 2, 1);
    }
    context.fillStyle = style.color;
    context.fillRect(0, 0, 1, 1);
    const colors = context.getImageData(0, 0, 2, 1).data;
    function luminance(offset: number) {
      const linear = [0, 1, 2].map((index) => {
        const value = (colors[offset + index] ?? 0) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return (linear[0] ?? 0) * 0.2126 + (linear[1] ?? 0) * 0.7152 + (linear[2] ?? 0) * 0.0722;
    }
    const a = luminance(0),
      b = luminance(4);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
}

function pixelOf(page: Page, name: string) {
  return page.evaluate((property) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No canvas');
    context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(property);
    context.fillRect(0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  }, name);
}

// Composite the worst cover, glow and glass at their own alpha before measuring text contrast.
export async function glassRatios(page: Page) {
  const alpha = await page.evaluate(() => {
    const img = document.querySelector('.desk-backdrop img');
    return img ? Number(getComputedStyle(img).opacity) : 0;
  });
  const [glow, foreground, muted, surface] = await Promise.all(
    ['--backdrop-glow', '--foreground', '--muted-foreground', '--glass'].map((name) => pixelOf(page, name)),
  );
  return page.evaluate(
    ({ glow, foreground, muted, surface, alpha }) => {
      const mix = (top: number[], below: number[], a: number) => below.map((c, i) => (top[i] ?? 0) * a + c * (1 - a));
      const light = glow.reduce((sum, channel) => sum + channel, 0) > 384;
      const under = mix(light ? [0, 0, 0] : [255, 255, 255], glow, alpha);
      const ground = mix(surface, under, (surface[3] ?? 255) / 255);
      const luminance = (rgb: number[]) => {
        const [r = 0, g = 0, b = 0] = rgb.map((channel) => {
          const value = channel / 255;
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ratio = (ink: number[]) => {
        const a = luminance(ink);
        const b = luminance(ground);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      };
      return { foreground: ratio(foreground), muted: ratio(muted) };
    },
    { glow, foreground, muted, surface, alpha },
  );
}

// The worst a cover can do under text: white under light ink, black under dark ink, at the backdrop's own opacity.
export async function worstCoverRatios(page: Page) {
  return page.evaluate(() => {
    const img = document.querySelector('.desk-backdrop img');
    if (!img) throw new Error('no cover');
    const alpha = Number(getComputedStyle(img).opacity);
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No canvas');
    const pixel = (color: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
    };
    const style = getComputedStyle(document.documentElement);
    const ground = pixel(style.getPropertyValue('--background'));
    const worst = ground.reduce((sum, channel) => sum + channel, 0) < 384 ? 255 : 0;
    const under = ground.map((channel) => Math.round(channel * (1 - alpha) + worst * alpha));
    const luminance = (rgb: number[]) => {
      const [r = 0, g = 0, b = 0] = rgb.map((channel) => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (name: string) => {
      const a = luminance(pixel(style.getPropertyValue(name)));
      const b = luminance(under);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    };
    return { alpha, foreground: ratio('--foreground'), muted: ratio('--muted-foreground') };
  });
}
