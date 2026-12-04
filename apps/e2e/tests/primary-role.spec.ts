import { expect, test } from './fixtures.ts';
import type { APIRequestContext, Page } from '@playwright/test';
import { DECK_STATE, PHONE_URL, SERVER_URL } from './hosts.ts';

const RESTARTED = { timeout: 30_000 };

type ModuleEntry = { name: string; status: string; reason?: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

async function moduleEntries(pc: APIRequestContext): Promise<ModuleEntry[]> {
  const res = await pc.get('/trpc/settings.modules');
  const body: unknown = await res.json();
  if (!isRecord(body) || !isRecord(body.result) || !Array.isArray(body.result.data)) return [];
  return body.result.data.flatMap((entry): ModuleEntry[] =>
    isRecord(entry) && typeof entry.name === 'string' && typeof entry.status === 'string'
      ? [
          {
            name: entry.name,
            status: entry.status,
            ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
          },
        ]
      : [],
  );
}

async function setRole(pc: APIRequestContext, role: 'standalone' | 'primary') {
  const res = await pc.post(`${SERVER_URL}/__fake/role`, { data: { role } });
  expect(res.ok()).toBe(true);
  await expect
    .poll(async () => {
      try {
        const list = await moduleEntries(pc);
        const audio = list.find((entry) => entry.name === 'audio');
        return role === 'primary' ? audio?.status === 'off' && audio?.reason === 'other-node' : audio?.status === 'on';
      } catch {
        return false;
      }
    }, RESTARTED)
    .toBe(true);
}

function watchErrors(page: Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedResponses: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('response', (response) => {
    if (response.status() >= 400) failedResponses.push(`${response.status()} ${response.url()}`);
  });
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  return { pageErrors, consoleErrors, failedResponses };
}

test('primary role hides desktop panels on 4K Desk, shows Gira sul PC in Impostazioni, and hides desktop tiles on 375x812 Deck with no console errors', async ({
  page,
  browser,
  pc,
}) => {
  test.setTimeout(60_000);
  await setRole(pc, 'primary');
  try {
    // Desk at 4K
    await page.setViewportSize({ width: 3840, height: 2160 });
    const deskWatch = watchErrors(page);

    await page.goto('/desk');
    const rail = page.getByRole('navigation', { name: 'Zone' });
    await expect(rail.getByRole('link', { name: 'Panoramica', exact: true })).toBeVisible();
    await expect(rail.getByRole('link', { name: 'Media', exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Pomodoro', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Prossimi giorni', exact: true })).toBeVisible();
    for (const heading of ['Audio', 'Media', 'Controlli', 'Consumo']) {
      await expect(page.getByRole('region', { name: heading, exact: true })).toHaveCount(0);
    }

    // Sistema keeps Server and Backup without desktop PC or Audio panels.
    await rail.getByRole('link', { name: 'Sistema', exact: true }).click();
    await expect(page).toHaveURL(/\/desk\/system$/);
    await expect(page.getByRole('region', { name: 'Server', exact: true }).first()).toBeVisible();
    await expect(page.getByRole('region', { name: 'Questo PC', exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Audio', exact: true })).toHaveCount(0);

    // Impostazioni shows "Gira sul PC" on desktop-bound modules and keeps other modules active.
    await rail.getByRole('link', { name: 'Impostazioni', exact: true }).click();
    const list = page.getByRole('navigation', { name: 'Sezioni' });
    for (const label of ['Audio', 'Media', 'Sistema']) {
      await expect(list.getByRole('link', { name: new RegExp(`^${label}\\s*Gira sul PC$`) })).toBeVisible();
    }
    for (const label of ['Post-it', 'Calendario', 'Pomodoro', 'Temi']) {
      await expect(list.getByRole('link', { name: new RegExp(`^${label}\\s*Attivo$`) })).toBeVisible();
    }
    await list.getByRole('link', { name: /^Audio\s*Gira sul PC$/ }).click();
    await expect(page.getByText('Gira sul PC: su questo server non viene avviato.', { exact: true })).toBeVisible();
    expect(deskWatch.pageErrors).toEqual([]);
    expect(deskWatch.consoleErrors, `failed: ${deskWatch.failedResponses.join(', ')}`).toEqual([]);
    expect(deskWatch.failedResponses).toEqual([]);

    // Deck at 375x812
    const context = await browser.newContext({
      storageState: DECK_STATE,
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
    });
    try {
      const deck = await context.newPage();
      const deckWatch = watchErrors(deck);
      await deck.goto(`${PHONE_URL}/deck`);
      await expect(deck.getByRole('button', { name: /^Pomodoro/ })).toBeVisible();
      await expect(deck.getByRole('button', { name: /^Audio/ })).toHaveCount(0);
      await expect(deck.getByRole('button', { name: /^Microfono/ })).toHaveCount(0);
      await expect(deck.getByRole('button', { name: /Blocca schermo/ })).toHaveCount(0);
      await expect(deck.getByRole('button', { name: 'Vai a Sistema' })).toHaveCount(0);
      await expect(deck.getByRole('region', { name: 'In riproduzione' })).toHaveCount(0);
      // Paired LAN deck mounts <Extraction />, which probes loopback-only `assistant.state` (pre-existing 403).
      const isLoopbackAssistant403 = (entry: string) =>
        entry.startsWith('403 ') && entry.includes('/trpc/assistant.state');
      const unexpectedFailures = deckWatch.failedResponses.filter((entry) => !isLoopbackAssistant403(entry));
      const expectedAssistant403s = deckWatch.failedResponses.length - unexpectedFailures.length;
      const unexpectedConsole = deckWatch.consoleErrors.filter(
        (text) => !text.includes('status of 403 (Forbidden)') || expectedAssistant403s === 0,
      );
      expect(deckWatch.pageErrors).toEqual([]);
      expect(unexpectedFailures).toEqual([]);
      expect(unexpectedConsole).toEqual([]);
      expect(deckWatch.consoleErrors.length).toBeLessThanOrEqual(expectedAssistant403s);
    } finally {
      await context.close();
    }
  } finally {
    await setRole(pc, 'standalone');
  }
});
