import { test as base, type APIRequestContext } from '@playwright/test';
import { PC_URL, PHONE_URL, askSupervisor } from './hosts.ts';

export { expect } from '@playwright/test';
export type { Page, APIRequestContext, Locator } from '@playwright/test';

// Wednesday 2026-11-04 10:00 Europe/Rome (CET), matching the date used by the visual specs and server TEST_NOW.
export const TEST_NOW = new Date('2026-11-04T10:00:00+01:00');

/**
 * Two API clients on the same fake server: `pc` calls it as the PC does (the desk, a media key), `phone` as a device
 * on the LAN would, with no trust of its own (see `fake.ts` for how the host tells them apart).
 */
export const test = base.extend<{ pc: APIRequestContext; phone: APIRequestContext; cleanServer: void }>({
  // A fake server process of its own for every test, started from the state the pairing setup left, and a new one
  // after it, so nothing is left to the next test.
  cleanServer: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright reads the fixture's dependencies from this pattern
    async ({}, use) => {
      await askSupervisor('unused');
      await use();
      await askSupervisor('next');
    },
    { auto: true },
  ],
  // A mocked answer still on its way when the test ends has nobody waiting for it: its error is not the test's.
  page: async ({ page }, provide) => {
    await provide(page);
    if (!page.isClosed()) await page.unrouteAll({ behavior: 'ignoreErrors' });
  },
  pc: async ({ playwright }, provide) => {
    const pc = await playwright.request.newContext({ baseURL: PC_URL });
    await provide(pc);
    await pc.dispose();
  },
  phone: async ({ playwright }, provide) => {
    const phone = await playwright.request.newContext({ baseURL: PHONE_URL });
    await provide(phone);
    await phone.dispose();
  },
});
