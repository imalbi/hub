import { expect, test } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';
import { deskRem } from './desk-scale.ts';

test('a running job streams output and stops after a hold', async ({ page, request }) => {
  await page.setViewportSize({ width: 3840, height: 2160 });
  // Jobs other specs of this process started stay in the history: clear it so the empty state is shown.
  await request.post(`${SERVER_URL}/__fake/jobs`, { data: { clear: true } });
  await page.goto('/desk/system?tab=jobs');
  await expect(page.getByRole('heading', { name: 'Nessun job' })).toBeVisible();
  const emptyBox = await page.getByRole('heading', { name: 'Nessun job' }).boundingBox();
  expect(emptyBox).not.toBeNull();
  const centerX = emptyBox!.x + emptyBox!.width / 2;
  expect(centerX).toBeGreaterThan(3840 * 0.4);
  expect(centerX).toBeLessThan(3840 * 0.6);
  await request.post(`${SERVER_URL}/__fake/jobs`, { data: { action: 'audio.cycleOutput' } });
  await expect(page.getByText('Cambia uscita audio').first()).toBeVisible();
  await expect(page.getByText('Riga 3')).toBeVisible();
  await expect(page.getByText(/Durata: \d+ s/).first()).toBeVisible();
  // The activity ball counts the job (and the playing fake track).
  const ball = page.getByRole('button', { name: /^Attività in corso: .*1 job/ });
  await expect(ball).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(ball).toHaveScreenshot('jobs-activity-ball.png', { animations: 'disabled' });
  await ball.click();
  const activity = page.getByRole('dialog', { name: 'Attività in corso' });
  await expect(activity.getByRole('button', { name: 'Apri Cambia uscita audio' })).toBeVisible();
  await expect(page.getByText('audio.cycleOutput', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  const cancel = page.getByRole('button', { name: 'Tieni premuto per annullare job' });
  await cancel.click();
  await expect(page.getByRole('button', { name: /Cambia uscita audio In esecuzione/ })).toBeVisible();
  await cancel.hover();
  await page.mouse.down();
  await page.waitForTimeout(900);
  await page.mouse.up();
  await expect(page.getByRole('button', { name: /Cambia uscita audio Annullato/ }).first()).toBeVisible();
  const log = page.locator('section[aria-label="Output"]').nth(1);
  await page.addStyleTag({
    content:
      'ul li:nth-child(n+4) { display: none } time { visibility: hidden } button[aria-pressed] .tabular-nums { display: none }',
  });
  await expect(log).toHaveScreenshot('jobs-log-4k.png', { animations: 'disabled' });
});

test('shared scrolling reserves the large jobs list gutter', async ({ page, request }) => {
  const response = await request.post(`${SERVER_URL}/__fake/jobs`, { data: { action: 'audio.cycleOutput' } });
  const { jobId } = await response.json();
  try {
    await page.goto('/desk/system?tab=jobs');
    await expect(page.getByRole('region', { name: 'Job', exact: true })).toHaveCSS('scrollbar-gutter', 'stable');
  } finally {
    expect((await request.post('/trpc/jobs.cancel', { data: { jobId, confirmed: true } })).ok()).toBe(true);
    await request.post(`${SERVER_URL}/__fake/jobs`, { data: { clear: true } });
  }
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
]) {
  test(`jobs list separates content from its stable track at ${viewport.width}x${viewport.height}`, async ({
    page,
    request,
  }) => {
    const response = await request.post(`${SERVER_URL}/__fake/jobs`, { data: { action: 'audio.cycleOutput' } });
    const { jobId } = await response.json();
    try {
      await page.setViewportSize(viewport);
      await page.goto('/desk/system?tab=jobs');
      const list = page.getByRole('region', { name: 'Job', exact: true });
      await expect(list).toHaveCSS('scrollbar-gutter', 'stable');
      await expect(list).toHaveCSS('padding-right', `${0.5 * deskRem(viewport.width)}px`);
    } finally {
      expect((await request.post('/trpc/jobs.cancel', { data: { jobId, confirmed: true } })).ok()).toBe(true);
      await request.post(`${SERVER_URL}/__fake/jobs`, { data: { clear: true } });
    }
  });
}
