import { dockOf, settled } from './dock.ts';
import { expect, test, type APIRequestContext, type Page } from './fixtures.ts';
import { revokeDevices } from './desktop.ts';
import { PHONE_URL, SERVER_URL } from './hosts.ts';
import { proposalCard } from './proposal.ts';

// HUB_E2E_SHOTS=<dir> keeps the screenshots for the side-by-side check with the approved board.
async function shot(page: Page, name: string) {
  if (process.env.HUB_E2E_SHOTS) await page.screenshot({ path: `${process.env.HUB_E2E_SHOTS}/${name}.png` });
}

const DAY = '2026-12-14';
const ASK = 'aggiungi il colloquio con Vetrix lunedì alle 11:15';
const TITLE = 'Aggiungi evento';

async function eventsOn(pc: APIRequestContext): Promise<Array<{ id: string; title: string; start: string | null }>> {
  const res = await pc.get(`/trpc/calendar.range?input=${encodeURIComponent(JSON.stringify({ from: DAY, to: DAY }))}`);
  expect(res.ok()).toBe(true);
  return (await res.json()).result.data;
}

async function clearEvents(pc: APIRequestContext) {
  for (const event of await eventsOn(pc))
    await pc.post('/trpc/calendar.remove', { data: { id: event.id }, headers: { 'content-type': 'application/json' } });
}

test('195 C: /chat proposal card at 375x812: Modifica saves the edited time, Annulla leaves nothing', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Proposal ${Date.now()}`;
  const context = await browser.newContext({ baseURL: PHONE_URL, viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  await clearEvents(pc);
  try {
    const code = (
      await (
        await pc.post('/trpc/pairing.createCode', {
          data: { scope: 'owner-desk' },
          headers: { 'content-type': 'application/json' },
        })
      ).json()
    ).result.data.code;
    await page.goto('/chat');
    await page.getByLabel('Codice').fill(code);
    await page.getByLabel('Nome del dispositivo').fill(deviceName);
    await page.getByRole('button', { name: 'Abbina' }).click();

    await page.getByPlaceholder('Chiedi a Hub').fill(ASK);
    await page.getByRole('button', { name: 'Invia' }).click();
    const card = proposalCard(page, TITLE);
    await expect(card.getByText('Colloquio conoscitivo 30 min (Google Meet)')).toBeVisible();
    await expect(page.getByText('Ho preparato la proposta. Non è ancora salvata')).toBeVisible();
    for (const name of ['Annulla', 'Modifica', 'Aggiungi'])
      await expect(card.getByRole('button', { name, exact: true })).toBeVisible();
    // Nothing is saved before the tap.
    expect(await eventsOn(pc)).toEqual([]);
    await shot(page, '1-proposta');

    await card.getByRole('button', { name: 'Modifica', exact: true }).click();
    await expect(card.getByLabel('Cosa')).toHaveValue('Colloquio conoscitivo 30 min (Google Meet)');
    await expect(card.getByLabel('Giorno')).toHaveValue(DAY);
    await card.getByLabel('Ora').fill('14:30');
    await shot(page, '2-modifica');
    await card.getByRole('button', { name: 'Salva e aggiungi', exact: true }).click();
    await expect(proposalCard(page, TITLE)).toHaveCount(0);
    await expect(
      page.getByRole('group', { name: /^Aggiunto: Colloquio conoscitivo.*lunedì 14 dicembre, 14:30$/ }),
    ).toBeVisible();
    await shot(page, '3-dopo-aggiungi');
    expect((await eventsOn(pc)).map((event) => event.start)).toEqual(['14:30']);

    // A second proposal, cancelled: still only the first event.
    await page.getByPlaceholder('Chiedi a Hub').fill(ASK);
    await page.getByRole('button', { name: 'Invia' }).click();
    await proposalCard(page, TITLE).getByRole('button', { name: 'Annulla', exact: true }).click();
    await expect(page.getByRole('group', { name: /^Annullata: / })).toBeVisible();
    expect(await eventsOn(pc)).toHaveLength(1);
  } finally {
    await clearEvents(pc);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await revokeDevices(pc, deviceName);
    await context.close();
  }
});

test('195 C: the same proposal card in the desk Assistente panel at 4K', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  await clearEvents(pc);
  try {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await dockOf(page).getByRole('button', { name: 'Assistente', exact: true }).click();
    const panel = page.getByRole('complementary', { name: 'Assistente' });
    await panel.getByPlaceholder('Chiedi a Hub').fill(ASK);
    await panel.getByRole('button', { name: 'Invia' }).click();
    const card = proposalCard(panel, TITLE);
    await expect(card.getByText('Colloquio conoscitivo 30 min (Google Meet)')).toBeVisible();
    await settled(page);
    await shot(page, 'desk-proposta');
    await card.getByRole('button', { name: 'Aggiungi', exact: true }).click();
    await expect(
      page.getByRole('group', { name: /^Aggiunto: Colloquio conoscitivo.*lunedì 14 dicembre, 11:15$/ }),
    ).toBeVisible();
    expect((await eventsOn(pc)).map((event) => event.start)).toEqual(['11:15']);
  } finally {
    await clearEvents(pc);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
  }
});

test('a proposal asked in a specialist thread stands under its message there, not in the main chat', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  await clearEvents(pc);
  try {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/desk/assistant');
    // An older question still waits in the main chat: the new card used to land under it.
    await page.getByPlaceholder('Chiedi a Hub').fill(ASK);
    await page.getByRole('button', { name: 'Invia' }).click();
    await expect(proposalCard(page, TITLE)).toHaveCount(1);

    await page.goto('/desk/assistant?tab=inbox&writer=calendar');
    await page.getByRole('textbox').fill(ASK);
    await page.getByRole('button', { name: 'Invia' }).click();
    const card = proposalCard(page, TITLE);
    await expect(card).toHaveCount(1);
    await shot(page, 'thread-proposta');

    await page.goto('/desk/assistant');
    await expect(page.getByText(ASK)).toHaveCount(1);
    await expect(proposalCard(page, TITLE)).toHaveCount(1);
    await proposalCard(page, TITLE).getByRole('button', { name: 'Annulla', exact: true }).click();
    await expect(proposalCard(page, TITLE)).toHaveCount(0);

    // Still in its place after a reload, and it saves from there.
    await page.goto('/desk/assistant?tab=inbox&writer=calendar');
    await card.getByRole('button', { name: 'Aggiungi', exact: true }).click();
    await expect(page.getByRole('group', { name: /^Aggiunto: Colloquio conoscitivo/ })).toBeVisible();
    expect(await eventsOn(pc)).toHaveLength(1);
  } finally {
    await clearEvents(pc);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
  }
});

test('a proposal Hub refuses says why on the card, without opening the form', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  try {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/desk/assistant');
    await page.getByPlaceholder('Chiedi a Hub').fill(ASK);
    await page.getByRole('button', { name: 'Invia' }).click();
    const card = proposalCard(page, TITLE);
    await expect(card).toBeVisible();
    await page.route('**/trpc/confirmations.confirm*', (route) =>
      route.fulfill({
        status: 409,
        json: [{ error: { message: 'Taken', code: -32009, data: { code: 'CONFLICT', httpStatus: 409 } } }],
      }),
    );
    await card.getByRole('button', { name: 'Aggiungi', exact: true }).click();
    await expect(card.getByRole('alert')).toHaveText(
      "In Hub c'è già qualcosa di uguale. Puoi annullare questa proposta.",
    );
    await shot(page, 'rifiutata');
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
  }
});

test('a proposal whose Annulla never reached Hub still waits', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  try {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/desk/assistant');
    await page.getByPlaceholder('Chiedi a Hub').fill(ASK);
    await page.getByRole('button', { name: 'Invia' }).click();
    const cancel = proposalCard(page, TITLE).getByRole('button', { name: 'Annulla', exact: true });
    await page.route('**/trpc/confirmations.deny*', (route) => route.abort());
    const failed = page.waitForEvent('requestfailed', (request) => request.url().includes('confirmations.deny'));
    await cancel.click();
    await failed;
    await page.unroute('**/trpc/confirmations.deny*');
    // The second tap reaches Hub: the card was not thrown away by the first.
    await cancel.click();
    await expect(page.getByRole('group', { name: /^Annullata: / })).toBeVisible();
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
  }
});
