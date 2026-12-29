import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { settled } from './dock.ts';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function holdQueries(page: Page, names: readonly string[]) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let seen = 0;
  await page.route('**/trpc/*', async (route) => {
    const paths = decodeURIComponent(new URL(route.request().url()).pathname).replace('/trpc/', '').split(',');
    if (!paths.some((path) => names.includes(path))) return route.fallback();
    seen += 1;
    await gate;
    await route.continue();
  });
  return {
    release,
    waitSeen: () => expect.poll(() => seen).toBeGreaterThanOrEqual(1),
  };
}

async function holdSubscription(page: Page, path: string) {
  let release = () => {};
  let seen = 0;
  await page.routeWebSocket(/\/trpc/, (socket) => {
    const server = socket.connectToServer();
    const ids = new Set<unknown>();
    const waiting: (string | Buffer)[] = [];
    let released = false;
    release = () => {
      released = true;
      for (const message of waiting) socket.send(message);
    };
    socket.onMessage((message) => {
      const value: unknown = JSON.parse(message.toString());
      for (const item of Array.isArray(value) ? value : [value])
        if (isObject(item) && isObject(item.params) && item.params.path === path) ids.add(item.id);
      server.send(message);
    });
    server.onMessage((message) => {
      const value: unknown = JSON.parse(message.toString());
      if (!released && isObject(value) && ids.has(value.id) && isObject(value.result) && value.result.type === 'data') {
        seen += 1;
        waiting.push(message);
      } else socket.send(message);
    });
  });
  return {
    release: () => release(),
    waitSeen: () => expect.poll(() => seen).toBeGreaterThanOrEqual(1),
  };
}

function expectSameTop(before: { y: number } | null, after: { y: number } | null, label: string, tolerance = 2) {
  if (!before || !after) throw new Error(`${label} must have a bounding box`);
  expect(Math.abs(after.y - before.y), `${label} moved from ${before.y} to ${after.y}`).toBeLessThanOrEqual(tolerance);
}

test('Impostazioni Calendario keeps Essenziale top while calendar.people loads', async ({ page }) => {
  const hold = await holdQueries(page, ['calendar.people']);
  try {
    await page.goto('/desk/settings/calendar');
    await hold.waitSeen();
    await settled(page);
    const essential = page.getByRole('region', { name: 'Essenziale' });
    const before = (await essential.count()) > 0 ? await essential.boundingBox() : null;
    const skeleton = page.getByRole('status', { name: 'Carico le impostazioni' });
    if (!before) await expect(skeleton).toBeVisible();
    hold.release();
    await expect(essential).toBeVisible();
    await expect(page.getByRole('region', { name: 'Persone' })).toBeVisible();
    await settled(page);
    if (before) expectSameTop(before, await essential.boundingBox(), 'Essenziale');
  } finally {
    hold.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('Impostazioni IA keeps Motore locale top while ia.status loads', async ({ page }) => {
  const hold = await holdQueries(page, ['ia.status']);
  try {
    await page.goto('/desk/settings/ia');
    await hold.waitSeen();
    const localEngine = page.getByRole('region', { name: 'Motore locale' });
    await expect(localEngine).toBeVisible();
    await settled(page);
    const before = await localEngine.boundingBox();
    hold.release();
    await expect(page.getByText('Disponibile', { exact: true })).toBeVisible();
    await settled(page);
    expectSameTop(before, await localEngine.boundingBox(), 'Motore locale');
  } finally {
    hold.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('Calendario keeps month grid top and hides Post-it behind skeleton while calendar.range loads', async ({
  page,
}) => {
  const hold = await holdQueries(page, ['calendar.range']);
  try {
    await page.goto('/desk/calendar');
    await hold.waitSeen();
    const grid = page.locator('[data-page-surface] section').first();
    await expect(grid).toBeVisible();
    const before = await grid.boundingBox();
    await expect(page.getByRole('region', { name: 'Post-it' })).toHaveCount(0);
    hold.release();
    await expect(page.getByRole('region', { name: 'Post-it' })).toBeVisible();
    await settled(page);
    expectSameTop(before, await grid.boundingBox(), 'Month grid');
  } finally {
    hold.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

for (const viewport of [
  { name: 'desk', width: 1920, height: 1080 },
  { name: 'phone', width: 375, height: 812 },
]) {
  test(`Sistema keeps bottom panels steady while dynamic rows load (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    const queries = await holdQueries(page, ['backup.state', 'health', 'settings.modules']);
    const monitors = await holdSubscription(page, 'system.onMonitors');
    try {
      await page.goto('/desk/system');
      await queries.waitSeen();
      await monitors.waitSeen();
      const target =
        viewport.name === 'phone'
          ? page.getByRole('heading', { name: 'Audio', exact: true })
          : page.getByRole('region', { name: 'Server' });
      await expect(target).toBeVisible();
      await settled(page);
      const before = await target.boundingBox();
      queries.release();
      monitors.release();
      await expect(page.getByRole('group', { name: 'Backup', exact: true })).toBeVisible();
      await settled(page);
      expectSameTop(before, await target.boundingBox(), viewport.name === 'phone' ? 'Audio heading' : 'Server reading');
    } finally {
      queries.release();
      monitors.release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}

test('Dispositivi keeps Step 2 and Agent tops while deckUrl, devices.list and settings.core load', async ({ page }) => {
  const hold = await holdQueries(page, ['devices.deckUrl', 'devices.list', 'settings.core']);
  try {
    await page.goto('/desk/devices');
    await hold.waitSeen();
    const step2 = page.getByRole('region', { name: 'Collega un telefono' }).getByRole('listitem').nth(1);
    const agent = page.getByRole('region', { name: 'Agent', exact: true });
    await expect(step2).toBeVisible();
    await settled(page);
    const beforeStep2 = await step2.boundingBox();
    const beforeAgent = (await agent.count()) > 0 ? await agent.boundingBox() : null;
    hold.release();
    await expect(page.getByRole('button', { name: 'Copia comando' })).toBeVisible();
    await expect(page.getByText(/serve la rete locale/)).toBeVisible();
    await settled(page);
    expectSameTop(beforeStep2, await step2.boundingBox(), 'Step 2');
    if (beforeAgent) expectSameTop(beforeAgent, await agent.boundingBox(), 'Agent section');
  } finally {
    hold.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});
