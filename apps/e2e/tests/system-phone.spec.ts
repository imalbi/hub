import { expect, test } from './fixtures.ts';

test.use({ cleanServer: true });

for (const width of [375, 390]) {
  test(`Sistema fits a ${width}px phone: one column, nothing leaves its panel`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await page.goto('/desk/system');
    const thisPc = page.getByRole('region', { name: 'Questo PC' });
    const audio = page.getByRole('region', { name: 'Audio', exact: true });
    await expect(thisPc.getByRole('button', { name: /^Accendi/ })).toBeVisible();
    await expect(audio.getByRole('button', { name: 'Casse' })).toBeVisible();
    await expect(audio.getByRole('slider', { name: 'Volume' })).toBeEnabled();
    await expect(audio.locator('[data-readout]').first()).toBeVisible();

    const problems = await page.evaluate(() => {
      const found: string[] = [];
      const root = document.documentElement;
      if (root.scrollWidth > root.clientWidth) found.push(`document ${root.scrollWidth} > ${root.clientWidth}`);
      for (const panel of document.querySelectorAll<HTMLElement>('section[data-panel]')) {
        const name = panel.querySelector('h2')?.textContent ?? '';
        if (panel.scrollWidth > panel.clientWidth) found.push(`${name}: ${panel.scrollWidth} > ${panel.clientWidth}`);
        const box = panel.getBoundingClientRect();
        for (const control of panel.querySelectorAll<HTMLElement>('button, input')) {
          const rect = control.getBoundingClientRect();
          const label = control.getAttribute('aria-label') ?? control.textContent ?? '';
          if (rect.left < box.left - 0.5 || rect.right > box.right + 0.5) found.push(`${name}: ${label} outside`);
          if (control.tagName === 'BUTTON' && rect.height < 43.5) found.push(`${name}: ${label} ${rect.height}px`);
        }
      }
      return found;
    });
    expect(problems).toEqual([]);

    const first = await thisPc.boundingBox();
    const second = await audio.boundingBox();
    const slider = await audio.getByRole('slider', { name: 'Volume' }).boundingBox();
    if (!first || !second || !slider) throw new Error('missing box');
    expect(second.y).toBeGreaterThanOrEqual(first.y + first.height);
    // The track has real width: most of the panel, not the leftover of one line.
    expect(slider.width).toBeGreaterThan(second.width * 0.7);

    const last = audio.locator('[data-readout]').last();
    await last.scrollIntoViewIfNeeded();
    await page.mouse.move(width / 2, 400);
    await page.mouse.wheel(0, 5000);
    const pill = page.locator('nav[aria-label="Zone"]');
    await expect
      .poll(async () => {
        const row = await last.boundingBox();
        const nav = await pill.boundingBox();
        return row && nav ? nav.y - (row.y + row.height) : -1;
      })
      .toBeGreaterThanOrEqual(0);
  });
}
