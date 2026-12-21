import { expect, test, type Locator } from './fixtures.ts';

async function expectEdgeAligned(card: Locator, scroller: Locator) {
  await expect(card).toBeVisible();
  await expect(scroller).toBeVisible();
  const handle = await card.elementHandle();
  if (!handle) throw new Error('Card element handle not found');
  const delta = await scroller.evaluate((el, cardEl) => {
    const cr = cardEl.getBoundingClientRect();
    const borderRight = Number.parseFloat(getComputedStyle(cardEl).borderRightWidth) || 0;
    const sr = el.getBoundingClientRect();
    return Math.abs(cr.right - borderRight - sr.right);
  }, handle);
  expect(delta).toBeLessThanOrEqual(1);
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 2560, height: 1440 },
]) {
  test(`card scrollers sit at the card edge at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);

    // Calendario (mese): day-panel aside scroller sits flush with the aside right edge.
    await page.goto('/desk/calendar');
    await expect(page.getByRole('button', { name: 'Mese', exact: true })).toBeVisible();
    const aside = page
      .locator('aside')
      .filter({ has: page.locator('.overflow-y-auto') })
      .first();
    await expectEdgeAligned(aside, aside.locator('.overflow-y-auto').first());

    // Dispositivi: right-hand access panel is its own scroller, flush with its card edge.
    await page.goto('/desk/devices');
    const accessPanel = page.getByRole('region', { name: 'Chi ha accesso' });
    await expectEdgeAligned(accessPanel, accessPanel);
  });
}
