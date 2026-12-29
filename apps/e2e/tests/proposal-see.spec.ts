import { clean } from './calendar-data.ts';
import { revokeDevices } from './desktop.ts';
import { dockOf } from './dock.ts';
import { expect, test, type APIRequestContext } from './fixtures.ts';
import { PHONE_URL, SERVER_URL } from './hosts.ts';
import { proposalCard } from './proposal.ts';

const json = { 'content-type': 'application/json' };
const ASK_EVENT = 'aggiungi il colloquio con Vetrix lunedì alle 11:15';
const ASK_SERIES = 'ripeti il corso di nuoto ogni mercoledì';
const ASK_NOTE = 'segna comprare pile AA';

async function enableAssistant(pc: APIRequestContext, enabled: boolean) {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled } });
  if (enabled) await pc.post('/trpc/assistant.newConversation', { headers: json });
}

test.afterEach(async ({ pc }) => {
  await clean(pc);
  await enableAssistant(pc, false).catch(() => {});
});

test('desk assistant: Vedi opens the saved day, highlights once, never replays on reload or back', async ({
  page,
  pc,
}) => {
  await enableAssistant(pc, true);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/desk');
  await dockOf(page).getByRole('button', { name: 'Assistente', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Assistente' });
  await panel.getByPlaceholder('Chiedi a Hub').fill(ASK_EVENT);
  await panel.getByRole('button', { name: 'Invia' }).click();

  const card = proposalCard(panel, 'Aggiungi evento');
  await card.getByRole('button', { name: 'Aggiungi', exact: true }).click();
  const decided = panel.getByRole('group', { name: /^Aggiunto: Colloquio conoscitivo/ });
  const see = decided.getByRole('button', { name: 'Vedi', exact: true });
  await expect(see).toBeVisible();

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await see.click();
  await expect(page).toHaveURL(/\/desk\/calendar\?day=2026-12-14$/);
  const dayPanel = page.getByRole('complementary', { name: 'lunedì 14 dicembre' });
  const entry = dayPanel.getByRole('button', { name: /Colloquio conoscitivo/ });
  await expect(entry).toBeVisible();
  await expect(entry).toHaveClass(/calendar-highlight/);
  await expect(entry).toHaveCSS('animation-duration', '1.44s');

  // After reload it does not replay.
  await page.reload();
  await expect(dayPanel.getByRole('button', { name: /Colloquio conoscitivo/ })).not.toHaveClass(/calendar-highlight/);

  // Going back and forward does not replay.
  await page.goBack();
  await page.goForward();
  await expect(dayPanel.getByRole('button', { name: /Colloquio conoscitivo/ })).not.toHaveClass(/calendar-highlight/);
});

test('Modifica changing the day opens the saved day, not the proposed day', async ({ page, pc }) => {
  await enableAssistant(pc, true);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/desk/assistant');
  await page.getByPlaceholder('Chiedi a Hub').fill(ASK_EVENT);
  await page.getByRole('button', { name: 'Invia' }).click();

  const card = proposalCard(page, 'Aggiungi evento');
  await card.getByRole('button', { name: 'Modifica', exact: true }).click();
  await card.getByLabel('Giorno').fill('2026-12-16');
  await card.getByRole('button', { name: 'Salva e aggiungi', exact: true }).click();

  const decided = page.getByRole('group', { name: /^Aggiunto: Colloquio conoscitivo/ });
  await decided.getByRole('button', { name: 'Vedi', exact: true }).click();
  await expect(page).toHaveURL(/\/desk\/calendar\?day=2026-12-16$/);
  const dayPanel = page.getByRole('complementary', { name: 'mercoledì 16 dicembre' });
  await expect(dayPanel.getByRole('button', { name: /Colloquio conoscitivo/ })).toHaveClass(/calendar-highlight/);
});

test('series proposal opens the first occurrence day and highlights it', async ({ page, pc }) => {
  await enableAssistant(pc, true);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/desk/assistant');
  await page.getByPlaceholder('Chiedi a Hub').fill(ASK_SERIES);
  await page.getByRole('button', { name: 'Invia' }).click();

  const card = proposalCard(page, 'Aggiungi serie');
  await card.getByRole('button', { name: 'Aggiungi', exact: true }).click();
  const decided = page.getByRole('group', { name: /^Aggiunto: Corso di nuoto/ });
  await decided.getByRole('button', { name: 'Vedi', exact: true }).click();

  // fromDay is Monday 2026-12-14, weekday is Wednesday -> first occurrence is 2026-12-16.
  await expect(page).toHaveURL(/\/desk\/calendar\?day=2026-12-16$/);
  const dayPanel = page.getByRole('complementary', { name: 'mercoledì 16 dicembre' });
  await expect(dayPanel.getByRole('button', { name: /Corso di nuoto/ })).toHaveClass(/calendar-highlight/);
});

test('non-calendar proposal has no Vedi button', async ({ page, pc }) => {
  await enableAssistant(pc, true);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/desk/assistant');
  await page.getByPlaceholder('Chiedi a Hub').fill(ASK_NOTE);
  await page.getByRole('button', { name: 'Invia' }).click();

  const card = proposalCard(page, 'Aggiungi post-it');
  await card.getByRole('button', { name: 'Aggiungi', exact: true }).click();
  const decided = page.getByRole('group', { name: /^Aggiunto: comprare pile AA/ });
  await expect(decided).toBeVisible();
  await expect(decided.getByRole('button', { name: 'Vedi', exact: true })).toHaveCount(0);
});

test('phone /chat: Vedi opens calendar on the right day and highlights under reduced motion', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone See ${Date.now()}`;
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 375, height: 812 },
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  await enableAssistant(pc, true);
  try {
    const code = (
      await (await pc.post('/trpc/pairing.createCode', { data: { scope: 'owner-desk' }, headers: json })).json()
    ).result.data.code;
    await page.goto('/chat');
    await page.getByLabel('Codice').fill(code);
    await page.getByLabel('Nome del dispositivo').fill(deviceName);
    await page.getByRole('button', { name: 'Abbina' }).click();

    await page.getByPlaceholder('Chiedi a Hub').fill(ASK_EVENT);
    await page.getByRole('button', { name: 'Invia' }).click();
    await proposalCard(page, 'Aggiungi evento').getByRole('button', { name: 'Aggiungi', exact: true }).click();

    const decided = page.getByRole('group', { name: /^Aggiunto: Colloquio conoscitivo/ });
    await decided.getByRole('button', { name: 'Vedi', exact: true }).click();
    await expect(page).toHaveURL(/\/desk\/calendar\?day=2026-12-14$/);
    const item = page.getByRole('listitem').filter({ hasText: 'Colloquio conoscitivo' }).first();
    await expect(item).toHaveClass(/calendar-highlight/);
    await expect(item).toHaveCSS('animation-name', 'none');
    await expect(item).not.toHaveCSS('box-shadow', 'none');
    await expect(item).not.toHaveClass(/calendar-highlight/, { timeout: 2000 });
  } finally {
    await revokeDevices(pc, deviceName);
    await context.close();
  }
});
