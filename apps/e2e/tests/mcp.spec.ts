import { expect, test } from './fixtures.ts';
import { askDanger, requestOf, timeLeft } from './confirmation.ts';
import { SERVER_PORT } from './hosts.ts';

test('desk shows an agent request and can deny it', async ({ page, pc }) => {
  await page.goto('/desk');
  const before = await (await pc.get(`http://localhost:${SERVER_PORT}/__fake/system`)).json();
  await askDanger(pc);
  const request = requestOf(page);
  await expect(request).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(request).toContainText('Locale chiede');
  await expect(request).toContainText('Sospendi PC');
  await expect(request).toHaveScreenshot('agent-confirmation-dock.png', timeLeft(page));
  await request.getByRole('button', { name: 'Cosa esegue' }).click();
  await expect(request).toHaveAccessibleDescription(/system\.suspend/);
  // As wide as the dock, above its row (board ConfermaDock).
  const details = await page.locator('pre').filter({ hasText: 'system.suspend' }).boundingBox();
  const row = await request.boundingBox();
  expect(details && row && details.x < row.x && details.y + details.height <= row.y).toBe(true);
  await request.getByRole('button', { name: 'Rifiuta' }).click();
  await expect(request).toHaveCount(0);
  expect(await (await pc.get(`http://localhost:${SERVER_PORT}/__fake/system`)).json()).toEqual(before);
});

test('holding confirms the action on the fake desktop', async ({ page, pc }) => {
  await page.goto('/desk');
  await askDanger(pc);
  const button = page.getByRole('button', { name: 'Tieni premuto per confermare' });
  await button.hover();
  await page.mouse.down();
  await page.waitForTimeout(900);
  await page.mouse.up();
  await expect
    .poll(async () => JSON.stringify(await (await pc.get(`http://localhost:${SERVER_PORT}/__fake/system`)).json()))
    .toContain('suspend');
});
