import { pickDay } from './day-field.ts';
import { expect, test } from './fixtures.ts';

// Sunday 15 November 2026, 10:00.
const NOW = new Date(2026, 10, 15, 10, 0);

test.use({ cleanServer: true });
test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: NOW });
});

for (const viewport of [
  { width: 375, height: 812 },
  { width: 3840, height: 2160 },
]) {
  test(`the repeat rule picks its days at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/desk/calendar');
    await page.getByRole('button', { name: 'Nuovo evento' }).click();
    const card = page.getByRole('dialog', { name: 'Nuovo evento' });
    await card.getByRole('textbox', { name: 'Titolo' }).fill('Corso di prova');
    await card.getByRole('switch', { name: 'Ripeti', exact: true }).click();
    await card.getByRole('button', { name: 'Lunedì', exact: true }).click();

    const from = card.getByRole('button', { name: 'Dal: ' });
    const typed = card.getByRole('textbox', { name: 'Oppure scrivi un giorno' });
    await from.click();
    await card.getByRole('button', { name: 'lunedì 16 novembre' }).click();
    await expect(from).toHaveAccessibleName('Dal: lunedì 16 novembre');
    await expect(from).toBeFocused();
    await expect(typed).toHaveCount(0);

    const until = card.getByRole('button', { name: 'Fino al: ' });
    await until.click();
    // Under its own field, inside the screen.
    const panel = typed.locator('xpath=ancestor::label/..');
    await expect(panel).toBeInViewport({ ratio: 0.99 });
    await expect(until).toBeInViewport({ ratio: 0.99 });
    const [button, box] = await Promise.all([until.boundingBox(), panel.boundingBox()]);
    expect(box?.y).toBeGreaterThanOrEqual((button?.y ?? 0) + (button?.height ?? 0));
    // A picker squeezed by nested boxes pushed the numbers off the letters of their week days.
    const head = panel.getByText('D', { exact: true });
    const sunday = card.getByRole('button', { name: 'domenica 15 novembre' });
    const [letter, number] = await Promise.all([head.boundingBox(), sunday.boundingBox()]);
    const middle = (part: typeof letter) => (part?.x ?? 0) + (part?.width ?? 0) / 2;
    expect(Math.abs(middle(letter) - middle(number))).toBeLessThan(1);
    await expect(sunday).toBeDisabled();
    await typed.fill('2026-11-13');
    await typed.press('Enter');
    await expect(card.getByText('Non capisco il giorno.')).toBeVisible();
    const dir = process.env.HUB_E2E_SHOTS;
    if (dir) await page.screenshot({ path: `${dir}/repeat-${viewport.width}.png` });

    await typed.press('Escape');
    await expect(typed).toHaveCount(0);
    await expect(card).toBeVisible();
    await expect(until).toBeFocused();

    await pickDay(card, 'Fino al', '2026-12-14');
    await expect(until).toHaveAccessibleName('Fino al: lunedì 14 dicembre');
    await until.click();
    await card.getByRole('button', { name: 'Senza fine' }).click();
    await expect(until).toHaveAccessibleName('Fino al: Senza fine');
    await pickDay(card, 'Fino al', '2026-12-14');

    const saved = page.waitForRequest((request) => request.url().includes('calendar.addSeries'));
    await card.getByRole('button', { name: 'Salva' }).click();
    expect((await saved).postData()).toContain('"fromDay":"2026-11-16","untilDay":"2026-12-14"');
    await expect(card).toHaveCount(0);
  });
}
