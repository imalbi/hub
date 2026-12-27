import type { APIRequestContext, Page } from '@playwright/test';
import { clean } from './calendar-data.ts';
import { pairDevice, revokeDevices } from './desktop.ts';
import { expect, TEST_NOW, test } from './fixtures.ts';
import { DECK_STATE, PHONE_URL } from './hosts.ts';

const json = { 'content-type': 'application/json' };
const note = /^Dati salvati .*in attesa di quelli aggiornati\.$/;
const phoneSize = { width: 375, height: 812 };

/** The stored copy as written, `null` when there is none. */
function stored(page: Page) {
  return page.evaluate(
    () =>
      new Promise<string | null>((resolve, reject) => {
        const open = indexedDB.open('hub-kept', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('copy');
        open.addEventListener('error', () => reject(new Error('no database')));
        open.onsuccess = () => {
          const request = open.result.transaction('copy').objectStore('copy').get('queries');
          request.onsuccess = () => {
            open.result.close();
            resolve(typeof request.result === 'string' ? request.result : null);
          };
        };
      }),
  );
}

function overwrite(page: Page, value: string) {
  return page.evaluate(
    (text) =>
      new Promise<void>((resolve) => {
        const open = indexedDB.open('hub-kept', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('copy');
        open.onsuccess = () => {
          const transaction = open.result.transaction('copy', 'readwrite');
          transaction.objectStore('copy').put(text, 'queries');
          transaction.oncomplete = () => {
            open.result.close();
            resolve();
          };
        };
      }),
    value,
  );
}

const copyHolds = (page: Page, text: string) =>
  expect.poll(async () => (await stored(page))?.includes(text) ?? false, { timeout: 10_000 }).toBe(true);

/** A page of this origin where the app does not run, so nothing writes over what a test does to the copy. */
const leaveApp = (page: Page) => page.goto('/icon.svg');

/** Every HTTP call waits until the returned function is called. */
async function holdServer(page: Page) {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  await page.route(/\/trpc\//, async (route) => {
    await promise;
    await route.continue();
  });
  return () => resolve();
}

const addEvent = (pc: APIRequestContext, title: string) =>
  pc.post('/trpc/calendar.add', { data: { title, day: '2026-11-04', start: '23:00' }, headers: json });

test.beforeEach(async ({ page, pc }) => {
  await clean(pc);
  await page.clock.install({ time: TEST_NOW });
});

test.afterEach(async ({ pc }) => {
  await clean(pc);
});

for (const [name, size] of [
  ['phone', phoneSize],
  ['desk', { width: 1920, height: 1080 }],
] as const) {
  test(`${name}: a slow server, the last data shows at once, marked old, then gives way`, async ({ page, pc }) => {
    await page.setViewportSize(size);
    await addEvent(pc, 'Visita di Nives');
    await page.goto('/desk/calendar');
    await expect(page.getByText('Visita di Nives').first()).toBeVisible();
    await copyHolds(page, 'Visita di Nives');
    await leaveApp(page);
    await addEvent(pc, 'Cena con Amos');

    const answer = await holdServer(page);
    await page.goto('/desk/calendar');
    await expect(page.getByText('Visita di Nives').first()).toBeVisible();
    await expect(page.getByText(note)).toBeVisible();
    await expect(page.getByText('Cena con Amos')).toHaveCount(0);
    if (name === 'phone') {
      // As under an iPhone's status bar: the note clears it, centred, and the page below does not leave the room twice.
      const heading = page.getByRole('heading', { name: 'Calendario' }).first();
      const before = (await heading.boundingBox())!;
      await page.addStyleTag({ content: ':root { --spacing-phone-top: 60px !important }' });
      const row = (await page.getByRole('status').filter({ hasText: note }).boundingBox())!;
      expect(row.y).toBeGreaterThanOrEqual(60);
      expect(row.x).toBeCloseTo(size.width - row.x - row.width, 0);
      expect(row.x).toBeGreaterThan(0);
      expect((await heading.boundingBox())!.y - before.y).toBeCloseTo(60, 0);
    }

    answer();
    await expect(page.getByText('Cena con Amos').first()).toBeVisible();
    await expect(page.getByText(note)).toHaveCount(0);
  });

  test(`${name}: a server that cannot be reached, the last data stays through a second opening`, async ({
    page,
    pc,
  }) => {
    await page.setViewportSize(size);
    await addEvent(pc, 'Visita di Nives');
    await page.goto('/desk/calendar');
    await copyHolds(page, 'Visita di Nives');
    await page.route(/\/trpc\//, (route) => route.abort());

    for (const opening of [1, 2]) {
      await page.reload();
      await expect(page.getByText('Visita di Nives').first(), `opening ${opening}`).toBeVisible();
      await expect(page.getByText(note)).toBeVisible();
      // Past the retries: the failed refresh must not take the data out of the copy.
      await page.clock.runFor(10_000);
      await copyHolds(page, 'Visita di Nives');
    }
  });
}

test('only the listed queries reach the storage', async ({ page, pc }) => {
  await addEvent(pc, 'Visita di Nives');
  const token = await pairDevice(pc, 'Telefono di Amos');
  try {
    await page.goto('/desk/devices');
    await expect(page.getByText('Telefono di Amos').first()).toBeVisible();
    await page.getByRole('link', { name: 'Calendario' }).click();
    await expect(page.getByText('Visita di Nives').first()).toBeVisible();
    await copyHolds(page, 'Visita di Nives');

    const text = (await stored(page)) ?? '';
    const copy: { clientState: { queries: { queryKey: [string[]] }[] } } = JSON.parse(text);
    const paths = [...new Set(copy.clientState.queries.map((query) => query.queryKey[0].join('.')))];
    expect(paths).toContain('calendar.range');
    const allowed = ['calendar.range', 'calendar.people', 'modules.enabled', 'layout.get', 'pomodoro.today'];
    expect(paths.filter((path) => !allowed.includes(path))).toEqual([]);
    expect(text).not.toContain('Telefono di Amos');
    expect(text).not.toContain(token);
  } finally {
    await revokeDevices(pc, 'Telefono di Amos');
  }
});

test('a refused token empties the copy', async ({ browser, pc }) => {
  await addEvent(pc, 'Visita di Nives');
  const token = await pairDevice(pc, 'Telefono di Amos');
  const context = await browser.newContext({ baseURL: PHONE_URL, viewport: phoneSize });
  try {
    const page = await context.newPage();
    await page.clock.install({ time: TEST_NOW });
    await page.goto('/icon.svg');
    await page.evaluate((value) => localStorage.setItem('hub.token', value), token);
    await page.goto('/desk/calendar');
    await expect(page.getByText('Visita di Nives').first()).toBeVisible();
    await copyHolds(page, 'Visita di Nives');
    await revokeDevices(pc, 'Telefono di Amos');

    await expect(page.getByRole('heading', { name: 'Abbina questo dispositivo' })).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => (await stored(page))?.includes('Visita di Nives') ?? false).toBe(false);
  } finally {
    await context.close();
    await revokeDevices(pc, 'Telefono di Amos');
  }
});

test('a copy left by a paired browser is dropped once it has no token', async ({ browser, pc }) => {
  await addEvent(pc, 'Visita di Nives');
  const context = await browser.newContext({ baseURL: PHONE_URL, viewport: phoneSize, storageState: DECK_STATE });
  try {
    const page = await context.newPage();
    await page.clock.install({ time: TEST_NOW });
    await page.goto('/desk/calendar');
    await copyHolds(page, 'Visita di Nives');
    await leaveApp(page);
    await page.evaluate(() => localStorage.removeItem('hub.token'));

    await page.goto('/desk/calendar');
    await expect(page.getByRole('heading', { name: 'Abbina questo dispositivo' })).toBeVisible();
    await expect.poll(async () => (await stored(page))?.includes('Visita di Nives') ?? false).toBe(false);
  } finally {
    await context.close();
  }
});

for (const [what, damage] of [
  ['of another build', (text: string) => text.replace(/"buster":"[^"]*"/, '"buster":"older"')],
  ['cut short', (text: string) => text.slice(0, text.length / 2)],
  ['of another shape', () => '{"timestamp":1,"clientState":null}'],
] as const) {
  test(`a copy ${what} is ignored and replaced`, async ({ browser, pc }) => {
    await addEvent(pc, 'Visita di Nives');
    // Paired: the shell is on screen before the server answers, so an empty page cannot pass for a refused copy.
    const context = await browser.newContext({ baseURL: PHONE_URL, viewport: phoneSize, storageState: DECK_STATE });
    try {
      const page = await context.newPage();
      await page.clock.install({ time: TEST_NOW });
      await page.goto('/desk/calendar');
      await expect(page.getByText('Visita di Nives').first()).toBeVisible();
      await copyHolds(page, 'Visita di Nives');
      await leaveApp(page);
      await overwrite(page, damage((await stored(page)) ?? ''));

      const answer = await holdServer(page);
      await page.goto('/desk/calendar');
      await expect(page.getByRole('heading', { name: 'Calendario' }).first()).toBeAttached();
      await page.clock.runFor(3000);
      await expect(page.getByText('Visita di Nives')).toHaveCount(0);
      await expect(page.getByText(note)).toHaveCount(0);

      answer();
      await expect(page.getByText('Visita di Nives').first()).toBeVisible();
      await copyHolds(page, 'Visita di Nives');
    } finally {
      await context.close();
    }
  });
}
