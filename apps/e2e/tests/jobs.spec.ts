import type { APIRequestContext } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';
import { deskRem } from './desk-scale.ts';
import { animationsIn } from './dock.ts';
import { controlSockets } from './sockets.ts';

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
  // The dock chip carries the same label, folded once the dock holds more than one chip.
  await expect(
    page.getByRole('region', { name: 'Job', exact: true }).getByText('Cambia uscita audio').first(),
  ).toBeVisible();
  await expect(page.getByText('Riga 3')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Oggi' })).toBeVisible();
  const row = page.getByRole('button', { name: /^Cambia uscita audio In esecuzione/ });
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  await expect(row.getByText(/\d+ s$/)).toBeVisible();
  await expect(row.locator('[aria-hidden]').last()).toBeVisible();
  const dock = page.getByRole('complementary', { name: /^Dock: .*1 job/ });
  await expect(dock).toBeVisible();
  await expect(dock).toHaveScreenshot('jobs-activity-dock.png', { animations: 'disabled' });
  await dock.getByRole('button', { name: 'Cambia uscita audio', exact: true }).click();
  await expect(dock.getByRole('button', { name: 'Apri', exact: true })).toBeVisible();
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

test('a new job row appears without animation under reduced motion', async ({ page, request }) => {
  // A job an earlier failed test left running would still be listed after the clear.
  const listed: { result: { data: { id: string; status: string }[] } } = await (
    await request.get('/trpc/jobs.list')
  ).json();
  for (const job of listed.result.data)
    if (job.status === 'running') await request.post('/trpc/jobs.cancel', { data: { jobId: job.id, confirmed: true } });
  await request.post(`${SERVER_URL}/__fake/jobs`, { data: { clear: true } });
  const ids: string[] = [];
  async function start() {
    const response = await request.post(`${SERVER_URL}/__fake/jobs`, { data: { action: 'audio.cycleOutput' } });
    ids.push((await response.json()).jobId);
  }
  try {
    await start();
    await page.goto('/desk/system?tab=jobs');
    const list = page.getByRole('region', { name: 'Job', exact: true });
    await expect(list.getByRole('button')).toHaveCount(1);
    await expect.poll(() => animationsIn(page, '[aria-label="Job"] li')).toBe(0);
    await start();
    await expect(list.getByRole('button')).toHaveCount(2);
    expect(await animationsIn(page, '[aria-label="Job"] li')).toBe(0);
  } finally {
    for (const jobId of ids) await request.post('/trpc/jobs.cancel', { data: { jobId, confirmed: true } });
    await request.post(`${SERVER_URL}/__fake/jobs`, { data: { clear: true } });
  }
});

async function resetFakeJobs(request: APIRequestContext) {
  const listed: { result: { data: { id: string; status: string }[] } } = await (
    await request.get('/trpc/jobs.list')
  ).json();
  for (const job of listed.result.data)
    if (job.status === 'running') await request.post('/trpc/jobs.cancel', { data: { jobId: job.id, confirmed: true } });
  await request.post(`${SERVER_URL}/__fake/jobs`, { data: { clear: true } });
}

test('a running job recovers missed output lines after the socket drops', async ({ page, request }) => {
  await resetFakeJobs(request);
  const sockets = await controlSockets(page);
  const response = await request.post(`${SERVER_URL}/__fake/jobs`, { data: { action: 'audio.cycleOutput' } });
  const { jobId } = await response.json();
  try {
    await page.goto('/desk/system?tab=jobs');
    const log = page.locator('section[aria-label="Output"]').nth(1);
    await expect(log.getByText('Riga 2', { exact: true })).toBeVisible();
    await sockets.cut();
    // Lines written while the page hears nothing.
    const written = async (): Promise<number> => {
      const input = encodeURIComponent(JSON.stringify({ jobId }));
      return (await (await request.get(`/trpc/jobs.output?input=${input}`)).json()).result.data.length;
    };
    const before = await written();
    await expect.poll(written).toBeGreaterThanOrEqual(before + 5);
    await sockets.restore();
    await expect(log.getByText('Riga 15', { exact: true })).toBeVisible({ timeout: 10000 });
    const numbers = await log.locator('ul li').evaluateAll((items) =>
      items
        .map((item) => /Riga (\d+)/.exec(item.textContent ?? '')?.[1])
        .filter((value): value is string => value !== undefined)
        .map(Number),
    );
    expect(numbers[0]).toBe(1);
    const max = numbers[numbers.length - 1] ?? 0;
    expect(max).toBeGreaterThanOrEqual(15);
    expect(numbers).toEqual(Array.from({ length: max }, (_, index) => index + 1));
  } finally {
    await sockets.restore();
    await request.post('/trpc/jobs.cancel', { data: { jobId, confirmed: true } });
    await request.post(`${SERVER_URL}/__fake/jobs`, { data: { clear: true } });
  }
});

test('a failed output read does not hide live job lines', async ({ page, request }) => {
  await resetFakeJobs(request);
  await page.route('**/trpc/jobs.output*', (route) => route.abort('failed'));
  const response = await request.post(`${SERVER_URL}/__fake/jobs`, { data: { action: 'audio.cycleOutput' } });
  const { jobId } = await response.json();
  try {
    await page.goto('/desk/system?tab=jobs');
    const log = page.locator('section[aria-label="Output"]').nth(1);
    await expect(log.getByText(/Riga \d+/).first()).toBeVisible();
    await expect.poll(() => log.locator('ul li').count()).toBeGreaterThanOrEqual(2);
    const numbers = await log.locator('ul li').evaluateAll((items) =>
      items
        .map((item) => /Riga (\d+)/.exec(item.textContent ?? '')?.[1])
        .filter((value): value is string => value !== undefined)
        .map(Number),
    );
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(numbers).toEqual(numbers.toSorted((a, b) => a - b));
  } finally {
    await page.unroute('**/trpc/jobs.output*');
    await request.post('/trpc/jobs.cancel', { data: { jobId, confirmed: true } });
    await request.post(`${SERVER_URL}/__fake/jobs`, { data: { clear: true } });
  }
});
