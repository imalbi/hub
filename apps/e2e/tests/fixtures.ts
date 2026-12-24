import { test as base, type APIRequestContext } from '@playwright/test';
import { PC_URL, PHONE_URL, askSupervisor } from './hosts.ts';

export { expect } from '@playwright/test';
export type { Page, APIRequestContext, Locator } from '@playwright/test';

// Wednesday 2026-11-04 10:00 Europe/Rome (CET), matching the date used by the visual specs and server TEST_NOW.
export const TEST_NOW = new Date('2026-11-04T10:00:00+01:00');

export type Options = { cleanServer: boolean };

/**
 * Two API clients on the same fake server: `pc` calls it as the PC does (the desk, a media key), `phone` as a device
 * on the LAN would, with no trust of its own (see `fake.ts` for how the host tells them apart).
 */
export const test = base.extend<Options & { pc: APIRequestContext; phone: APIRequestContext; freshState: void }>({
  // A fake server process of its own for this test, started from the state the pairing setup left, and a new one
  // after it, so nothing is left to the next spec.
  cleanServer: [false, { option: true }],
  // One fake server serves a whole shard: without this, a test inherits the previous test's assistant conversation
  // (its follow-up topics narrow the offered tools), and the result depends on shard order.
  freshState: [
    async ({ playwright, cleanServer }, use) => {
      if (cleanServer) await askSupervisor('unused');
      const pc = await playwright.request.newContext({ baseURL: PC_URL });
      // clearHistory, not newConversation: a rebuilt fake server restores the latest stored conversation.
      const reset = await pc.post('/trpc/assistant.clearHistory', { data: { confirmed: true } });
      await pc.dispose();
      if (!reset.ok()) throw new Error(`freshState: assistant.clearHistory answered ${reset.status()}`);
      await use();
      if (cleanServer) await askSupervisor('next');
    },
    { auto: true },
  ],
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
