import type { Page, Request, Route } from '@playwright/test';
import { expect, test } from './fixtures.ts';

const failure = {
  error: { message: 'Fixture failure', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } },
};

const QUERY_ERROR_TITLE = 'Alcuni dati non si sono caricati';
const QUERY_ERROR_TOAST = '[data-toast="query-error"]';

async function failWith500(page: Page, failing: string[]) {
  const counts = new Map<string, number>();
  const handler = async (route: Route, request: Request) => {
    const names = decodeURIComponent(new URL(request.url()).pathname.replace('/trpc/', '')).split(',');
    const hits = names.filter((name) => failing.includes(name));
    if (hits.length === 0) return route.fallback();
    for (const name of hits) counts.set(name, (counts.get(name) ?? 0) + 1);
    if (hits.length === names.length) {
      return route.fulfill({ status: 500, json: names.map(() => failure) }).catch(() => undefined);
    }
    let real: unknown;
    try {
      real = await (await route.fetch()).json();
    } catch {
      return route.abort().catch(() => undefined);
    }
    const results = Array.isArray(real) ? real : [];
    return route
      .fulfill({
        status: 500,
        json: names.map((name, index) => (failing.includes(name) ? failure : results[index])),
      })
      .catch(() => undefined);
  };
  await page.route('**/trpc/*', handler);
  return {
    counts,
    restore: () => page.unroute('**/trpc/*', handler),
  };
}

function batchHas(url: string, procedure: string): boolean {
  const pathname = decodeURIComponent(new URL(url).pathname);
  if (!pathname.startsWith('/trpc/')) return false;
  return pathname.slice('/trpc/'.length).split(',').includes(procedure);
}

test('two silent queries failing with 500 on first load show exactly one error toast', async ({ page }) => {
  const stub = await failWith500(page, ['settings.modules', 'backup.state']);
  try {
    await page.goto('/desk/system');
    // `settings.modules` sets `retry: false`; `backup.state` uses the default three retries before `onError`.
    await expect.poll(() => stub.counts.get('settings.modules') ?? 0, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(() => stub.counts.get('backup.state') ?? 0, { timeout: 15_000 }).toBeGreaterThanOrEqual(4);
    const toast = page.locator(QUERY_ERROR_TOAST);
    await expect(toast).toHaveCount(1);
    await expect(toast).toHaveRole('alert');
    await expect(toast).toContainText(QUERY_ERROR_TITLE);
  } finally {
    await stub.restore();
  }
});

test('a failing refresh over data already shown raises no error toast', async ({ page }) => {
  const modulesReady = page.waitForResponse((res) => res.ok() && batchHas(res.url(), 'settings.modules'));
  const backupReady = page.waitForResponse((res) => res.ok() && batchHas(res.url(), 'backup.state'));
  await page.goto('/desk/system');
  await Promise.all([modulesReady, backupReady]);

  const stub = await failWith500(page, ['settings.modules', 'backup.state']);
  try {
    // Navigate within the SPA so the QueryClient cache stays populated for the refetch on return.
    await page.getByRole('link', { name: 'Panoramica', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Widget' })).toBeVisible();
    await page.getByRole('link', { name: 'Sistema', exact: true }).click();
    await expect.poll(() => stub.counts.get('settings.modules') ?? 0, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(() => stub.counts.get('backup.state') ?? 0, { timeout: 15_000 }).toBeGreaterThanOrEqual(4);
    await expect(page.locator(QUERY_ERROR_TOAST)).toHaveCount(0);
  } finally {
    await stub.restore();
  }
});

test('a query with its own inline error raises no fallback toast', async ({ page }) => {
  const stub = await failWith500(page, ['devices.list']);
  try {
    await page.goto('/desk/devices');
    const list = page.getByRole('region', { name: 'Telefoni e tablet' });
    await expect(list.getByRole('alert')).toHaveText('Impossibile leggere i dispositivi. Riprova.', {
      timeout: 15_000,
    });
    await expect(page.locator(QUERY_ERROR_TOAST)).toHaveCount(0);
  } finally {
    await stub.restore();
  }
});
