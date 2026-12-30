import type { Browser } from '@playwright/test';
import { expect, TEST_NOW, test, type APIRequestContext, type Page } from './fixtures.ts';
import { dockOf, settled } from './dock.ts';
import { revokeDevices } from './desktop.ts';
import { DECK_STATE, PHONE_URL, SERVER_URL } from './hosts.ts';
import { addProposal } from './proposal.ts';

const RESTARTED = { timeout: 30_000 };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

async function readNodeState(
  pc: APIRequestContext,
): Promise<{ role: string; peers: Array<{ nodeId: string; online: boolean }> } | null> {
  try {
    const res = await pc.get('/trpc/nodes.state');
    if (!res.ok()) return null;
    const body: unknown = await res.json();
    if (!isRecord(body) || !isRecord(body.result) || !isRecord(body.result.data)) return null;
    const data = body.result.data;
    if (typeof data.role !== 'string' || !Array.isArray(data.peers)) return null;
    const peers = data.peers.filter(
      (item): item is { nodeId: string; online: boolean } =>
        isRecord(item) && typeof item.nodeId === 'string' && typeof item.online === 'boolean',
    );
    return { role: data.role, peers };
  } catch {
    return null;
  }
}

async function setNode(pc: APIRequestContext, body: { online?: boolean; reset?: boolean }) {
  const res = await pc.post(`${SERVER_URL}/__fake/node`, { data: body });
  expect(res.ok()).toBe(true);
  if (body.reset) {
    const expectedRole = process.env.HUB_E2E_NODE === '1' ? 'primary' : 'standalone';
    await expect
      .poll(async () => {
        const state = await readNodeState(pc);
        if (!state || state.role !== expectedRole) return false;
        return expectedRole === 'primary'
          ? state.peers.some((peer) => peer.nodeId === 'pc-main' && peer.online)
          : state.peers.length === 0;
      }, RESTARTED)
      .toBe(true);
    return;
  }
  await expect
    .poll(async () => {
      const state = await readNodeState(pc);
      if (!state || state.role !== 'primary') return null;
      return state.peers.find((peer) => peer.nodeId === 'pc-main')?.online ?? null;
    }, RESTARTED)
    .toBe(body.online ?? true);
}

// The card can remount once when its turn lands (verify 2026-12-12: "Element is not attached" mid-hold),
// so a hold that did not confirm is tried again on the fresh button.
async function holdButtonFor(page: Page, name: string, done: string, durationMs = 1250) {
  const button = page.getByRole('button', { name });
  const confirmed = page.getByText(done, { exact: true }).first();
  await expect(async () => {
    if (await confirmed.isVisible()) return;
    await button.hover({ timeout: 2_000 });
    await page.mouse.down();
    await page.waitForTimeout(durationMs);
    await page.mouse.up();
    await expect(confirmed).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

test('deck-scoped device cannot use /chat and sees notice', async ({ browser }) => {
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    storageState: DECK_STATE,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  try {
    await page.goto('/chat');
    await expect(page.getByText('Questo dispositivo ha solo i comandi del Deck')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Apri Deck' })).toBeVisible();
    await expect(page.getByPlaceholder('Chiedi a Hub')).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('deck-scoped device cannot use /desk/messaggi and sees notice', async ({ browser }) => {
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    storageState: DECK_STATE,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  try {
    await page.goto('/desk/messaggi');
    await expect(page.getByText('Questo dispositivo ha solo i comandi del Deck')).toBeVisible();
    await expect(
      page.getByText('La posta richiede un codice per la scrivania dal PC Hub. Da qui puoi comunque usare il Deck.'),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Apri Deck' })).toBeVisible();
    await expect(page.getByText('Impossibile caricare la posta')).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('A4: /chat conversation flow, clarification, confirmation hold, new conversation, and PC off on phone', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Chat ${Date.now()}`;
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();

  let nodeModified = false;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });

  try {
    // 1. Standalone Desk manifest is served with start_url "/desk".
    const manifestRes = await page.request.get('/desk.webmanifest');
    expect(manifestRes.ok()).toBe(true);
    const manifest: unknown = await manifestRes.json();
    expect(isRecord(manifest) && manifest.start_url === '/desk').toBe(true);

    // 2. Pair phone browser on /chat as owner-desk.
    const codeRes = await pc.post('/trpc/pairing.createCode', {
      data: { scope: 'owner-desk' },
      headers: { 'content-type': 'application/json' },
    });
    expect(codeRes.ok()).toBe(true);
    const code = (await codeRes.json()).result.data.code;

    await page.goto('/chat');
    await page.getByLabel('Codice').fill(code);
    await page.getByLabel('Nome del dispositivo').fill(deviceName);
    await page.getByRole('button', { name: 'Abbina' }).click();

    await expect(page.getByRole('heading', { level: 1, name: 'Hub' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Nuova conversazione' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Chat' })).toBeVisible();
    await expect(page.getByRole('tab', { name: /Inbox/ })).toBeVisible();
    await expect(page.getByText('Chiedi qualcosa a Hub')).toBeVisible();

    // 3. Turn 1 -> Turn 2 in the same conversation remembers turn 1; survives reload.
    const composer = page.getByPlaceholder('Chiedi a Hub');
    await composer.fill('segna compra il latte');
    await page.getByRole('button', { name: 'Invia' }).click();
    // Changes to the owner's data are proposals (step 195): the note exists only after Aggiungi.
    await addProposal(page, 'Aggiungi post-it', 'compra il latte');

    await composer.fill('segna quanto ho chiesto prima');
    await page.getByRole('button', { name: 'Invia' }).click();
    await addProposal(page, 'Aggiungi post-it', 'Prima: segna compra il latte');

    await page.reload();
    await expect(page.getByText('Ho preparato la proposta.')).toHaveCount(2);

    // 4. Clarification with option choices (AssistantAnswer.options).
    await page.getByPlaceholder('Chiedi a Hub').fill("metti su d'autobank");
    await page.getByRole('button', { name: 'Invia' }).click();
    await expect(page.getByRole('paragraph').filter({ hasText: 'Quale brano vuoi riprodurre?' })).toBeVisible();
    await page.getByRole('radio', { name: /Autobahn \(2009 Remaster\)/ }).click();
    await expect(page.getByText('Riproduco "Autobahn (2009 Remaster)" di Kraftwerk.')).toBeVisible();

    // 5. Clarification via composer / free-text reply.
    await page.getByPlaceholder('Chiedi a Hub').fill('prepara la scrivania');
    await page.getByRole('button', { name: 'Invia' }).click();
    await expect(page.getByRole('paragraph').filter({ hasText: 'Quale uscita audio vuoi usare?' })).toBeVisible();
    // Nothing to choose from: a plain question, not a card with a lone "Altro".
    await expect(page.getByRole('radio')).toHaveCount(0);
    await page.getByPlaceholder('Chiedi a Hub').fill('Cuffie');
    await page.getByRole('button', { name: 'Invia' }).click();
    await expect(page.getByPlaceholder('Chiedi a Hub')).toHaveValue('');
    const audioTrace = page.getByRole('button', { name: 'Audio', exact: true });
    await expect(audioTrace).toBeVisible();
    await expect(audioTrace).toHaveAttribute('aria-expanded', 'false');
    await audioTrace.click();
    await expect(audioTrace).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByText('Seleziona uscita audio')).toBeVisible();
    await expect(page.getByText('audio.setOutput')).toHaveCount(0);

    // 6. Dangerous action: inline ApprovalCard, Annulla denies without running, HoldButton confirms.
    const readSystemCalls = async (): Promise<unknown[]> =>
      (await (await pc.get(`${SERVER_URL}/__fake/system`)).json()).calls;
    const beforeCalls = (await readSystemCalls()).length;

    await page.getByPlaceholder('Chiedi a Hub').fill('spegni il pc');
    await page.getByRole('button', { name: 'Invia' }).click();
    await expect(page.getByText('Serve la tua conferma')).toBeVisible();
    await expect(page.getByText('system.powerOff')).toBeVisible();
    await page.getByRole('button', { name: 'Annulla' }).click();
    await expect(page.getByText('Annullato', { exact: true }).first()).toBeVisible();

    expect((await readSystemCalls()).slice(beforeCalls)).toEqual([]);

    await page.getByPlaceholder('Chiedi a Hub').fill('spegni il pc');
    await page.getByRole('button', { name: 'Invia' }).click();
    await expect(page.getByRole('button', { name: 'Tieni premuto per confermare' })).toBeVisible();
    await holdButtonFor(page, 'Tieni premuto per confermare', 'Confermato');

    await expect
      .poll(async () => (await readSystemCalls()).slice(beforeCalls))
      .toContainEqual(['systemctl', 'poweroff']);

    // 7. New conversation clears the thread and resets context.
    await page.getByRole('button', { name: 'Nuova conversazione' }).click();
    await expect(page.getByText('Chiedi qualcosa a Hub')).toBeVisible();
    await expect(page.getByText('Ho preparato la proposta.')).toHaveCount(0);

    await page.getByPlaceholder('Chiedi a Hub').fill('segna quanto ho chiesto prima');
    await page.getByRole('button', { name: 'Invia' }).click();
    await addProposal(page, 'Aggiungi post-it', 'Nessun turno precedente');

    // 8. PC off shows compact PcOffNote + reason line and disables the composer.
    nodeModified = true;
    await setNode(pc, { online: false });
    await page.reload();
    await expect(page.getByText('PC spento')).toBeVisible();
    await expect(page.getByText('Il PC è spento: le risposte usano il suo modello.')).toBeVisible();
    await expect(page.getByPlaceholder('Chiedi a Hub')).toBeDisabled();
  } finally {
    // A power-off request left pending would show in the next attempt's empty thread and keep it from being empty.
    await page
      .getByRole('button', { name: 'Annulla' })
      .click({ timeout: 2_000 })
      .catch(() => {});
    if (nodeModified) {
      await setNode(pc, { reset: true }).catch(() => {});
    }
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('A5: /chat plain answer without tool call shows answer bubble and no tool rows', async ({
  browser,
  page: deskPage,
  pc,
}) => {
  const deviceName = `iPhone Plain ${Date.now()}`;
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();

  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });

  try {
    const codeRes = await pc.post('/trpc/pairing.createCode', {
      data: { scope: 'owner-desk' },
      headers: { 'content-type': 'application/json' },
    });
    expect(codeRes.ok()).toBe(true);
    const code = (await codeRes.json()).result.data.code;

    await page.goto('/chat');
    await page.getByLabel('Codice').fill(code);
    await page.getByLabel('Nome del dispositivo').fill(deviceName);
    await page.getByRole('button', { name: 'Abbina' }).click();

    await expect(page.getByPlaceholder('Chiedi a Hub')).toBeVisible();
    await page.getByPlaceholder('Chiedi a Hub').fill('come funziona Hub?');
    await page.getByRole('button', { name: 'Invia' }).click();

    await expect(page.getByText('Hub controlla il PC dalla scrivania o dal telefono.')).toBeVisible();
    await expect(page.getByRole('button', { name: /Fatto|Errore/ })).toHaveCount(0);

    await page.reload();
    await expect(page.getByText('Hub controlla il PC dalla scrivania o dal telefono.')).toBeVisible();
    await expect(page.getByRole('button', { name: /Fatto|Errore/ })).toHaveCount(0);

    // Also verify the desk panel at 4K renders the same plain answer without tool rows.
    await deskPage.setViewportSize({ width: 3840, height: 2160 });
    await deskPage.goto('/desk');
    await deskPage.getByRole('button', { name: 'Assistente', exact: true }).click();
    const panel = deskPage.getByRole('complementary', { name: 'Assistente' });
    await expect(panel.getByText('Hub controlla il PC dalla scrivania o dal telefono.')).toBeVisible();
    await expect(panel.getByRole('button', { name: /Fatto|Errore/ })).toHaveCount(0);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('B5: /chat streams partial text progressively and stays once after reload', async ({
  browser,
  page: deskPage,
  pc,
}) => {
  const deviceName = `iPhone Stream ${Date.now()}`;
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();

  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });

  try {
    const codeRes = await pc.post('/trpc/pairing.createCode', {
      data: { scope: 'owner-desk' },
      headers: { 'content-type': 'application/json' },
    });
    expect(codeRes.ok()).toBe(true);
    const code = (await codeRes.json()).result.data.code;

    await page.goto('/chat');
    await page.getByLabel('Codice').fill(code);
    await page.getByLabel('Nome del dispositivo').fill(deviceName);
    await page.getByRole('button', { name: 'Abbina' }).click();

    await expect(page.getByPlaceholder('Chiedi a Hub')).toBeVisible();
    await page.getByPlaceholder('Chiedi a Hub').fill('riassumi le note');
    await page.getByRole('button', { name: 'Invia' }).click();

    await expect(page.getByText('Hai un post-it', { exact: false })).toBeVisible();
    expect(await page.getByText('da controllare.', { exact: false }).count()).toBe(0);

    await expect(page.getByText('Hai un post-it aperto per oggi da controllare.')).toBeVisible();
    await expect(page.getByText('Hai un post-it aperto per oggi da controllare.')).toHaveCount(1);

    await page.reload();
    await expect(page.getByText('Hai un post-it aperto per oggi da controllare.')).toBeVisible();
    await expect(page.getByText('Hai un post-it aperto per oggi da controllare.')).toHaveCount(1);

    await deskPage.setViewportSize({ width: 3840, height: 2160 });
    await deskPage.goto('/desk');
    await deskPage.getByRole('button', { name: 'Assistente', exact: true }).click();
    const panel = deskPage.getByRole('complementary', { name: 'Assistente' });
    await expect(panel.getByText('Hai un post-it aperto per oggi da controllare.')).toBeVisible();
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('B3: /chat Inbox tab shows unread count, opening marks read and shows empty state when cleared', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Inbox ${Date.now()}`;
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();

  await pc.post(`${SERVER_URL}/__fake/schedules`, { data: { clear: true, nowMs: TEST_NOW.getTime() } });
  await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'clear' } });
  const seedRes = await pc.post(`${SERVER_URL}/__fake/inbox`, {
    data: {
      mode: 'seed',
      items: [
        {
          writer: 'backup',
          title: 'Brief del mattino',
          summary: 'Tre riunioni oggi e una risposta attesa su Lavoro.',
          link: '/desk',
          dedupeKey: `e2e-chat-b3-1-${Date.now()}`,
          createdAtMs: TEST_NOW.getTime(),
        },
        {
          writer: 'lavoro',
          title: 'Nuove offerte trovate',
          summary: 'Due annunci compatibili salvati in Ricerca.',
          link: null,
          dedupeKey: `e2e-chat-b3-2-${Date.now()}`,
          createdAtMs: TEST_NOW.getTime() - 86_400_000,
        },
      ],
    },
  });
  expect(seedRes.ok()).toBe(true);

  try {
    const codeRes = await pc.post('/trpc/pairing.createCode', {
      data: { scope: 'owner-desk' },
      headers: { 'content-type': 'application/json' },
    });
    expect(codeRes.ok()).toBe(true);
    const code = (await codeRes.json()).result.data.code;

    await page.clock.setFixedTime(TEST_NOW);
    await page.goto('/chat');
    await page.getByLabel('Codice').fill(code);
    await page.getByLabel('Nome del dispositivo').fill(deviceName);
    await page.getByRole('button', { name: 'Abbina' }).click();

    const inboxTab = page.getByRole('tab', { name: /Inbox/ });
    await expect(inboxTab).toBeVisible();
    await expect(inboxTab).toContainText('2');

    await inboxTab.click();
    // The drop is sized from the invisible control: its hidden badge must be as wide as the painted one.
    const widths = await page.evaluate(() => {
      const control = document.querySelector<HTMLElement>('[data-liquid-tab="inbox"]');
      const painted = control?.parentElement?.previousElementSibling?.children[1];
      return { control: control?.offsetWidth ?? 0, painted: painted instanceof HTMLElement ? painted.offsetWidth : -1 };
    });
    expect(widths.control).toBe(widths.painted);
    await expect(page.getByRole('button', { name: 'Nuova conversazione' })).toHaveCount(0);
    await expect(page.getByText('Oggi', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Ieri', { exact: true })).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Backup, Tre riunioni oggi e una risposta attesa su Lavoro.' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Lavoro, Due annunci compatibili salvati in Ricerca.' }),
    ).toBeVisible();

    await page.getByRole('button', { name: 'Backup, Tre riunioni oggi e una risposta attesa su Lavoro.' }).click();
    await expect(page.getByRole('button', { name: "Torna all'inbox", exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Nuova conversazione' })).toHaveCount(0);
    await expect(page.locator('nav[aria-label="Zone"]').getByPlaceholder(/^Chiedi a /)).toHaveCount(0);
    await expect(
      page.locator('[data-inbox-layer="thread"]').getByText('Tre riunioni oggi e una risposta attesa su Lavoro.'),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Apri pagina' })).toBeVisible();

    await page.getByRole('button', { name: "Torna all'inbox", exact: true }).click();
    await expect(inboxTab).toContainText('1');
    await expect(
      page.getByRole('button', { name: 'Lavoro, Due annunci compatibili salvati in Ricerca.' }),
    ).toBeVisible();

    const clearRes = await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'clear' } });
    expect(clearRes.ok()).toBe(true);
    // With no message left, a specialist can still be found and asked.
    await page.getByRole('button', { name: 'Calendario, Agenda, impegni e proposte della segretaria' }).click();
    await expect(page.getByPlaceholder('Chiedi a Calendario')).toBeVisible();
    await page.getByRole('button', { name: "Torna all'inbox", exact: true }).click();
    await expect(inboxTab).not.toContainText('1');
  } finally {
    await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'clear' } }).catch(() => {});
    await pc.post(`${SERVER_URL}/__fake/schedules`, { data: { clear: true, nowMs: null } }).catch(() => {});
    await revokeDevices(pc, deviceName);
    await context.close();
  }
});

test('C3: /chat header is plain text without notification menu, and push switch lives in Impostazioni', async ({
  browser,
  pc,
}) => {
  const deviceName = `e2e-chat-c3-on-${Date.now()}`;
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();

  try {
    const swRes = await pc.get(`${PHONE_URL}/chat-sw.js`);
    expect(swRes.ok()).toBe(true);
    const contentType = swRes.headers()['content-type'] ?? '';
    expect(contentType).toMatch(/javascript/);
    const swBody = await swRes.text();
    expect(swBody).toContain("addEventListener('push'");
    expect(swBody).not.toContain("addEventListener('fetch'");

    const codeRes = await pc.post('/trpc/pairing.createCode', {
      data: { scope: 'owner-desk' },
      headers: { 'content-type': 'application/json' },
    });
    expect(codeRes.ok()).toBe(true);
    const code = (await codeRes.json()).result.data.code;

    await page.goto('/chat');
    await page.getByLabel('Codice').fill(code);
    await page.getByLabel('Nome del dispositivo').fill(deviceName);
    await page.getByRole('button', { name: 'Abbina' }).click();

    await expect(page.getByRole('heading', { level: 1, name: 'Hub' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Hub' })).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: 'Menu Hub' })).toHaveCount(0);
    await expect(page.getByRole('switch', { name: 'Notifiche' })).toHaveCount(0);

    await page.goto('/desk/settings');
    const pushSwitch = page.getByRole('switch', { name: 'Notifiche' });
    await expect(pushSwitch).toBeVisible();
    await expect(pushSwitch).not.toBeChecked();
    await expect(
      page.getByText('Avvisa su questo telefono quando arriva qualcosa in Inbox o serve una conferma.'),
    ).toBeVisible();
  } finally {
    await revokeDevices(pc, deviceName);
    await context.close();
  }
});

test('C3: Impostazioni shows home-screen note when browser lacks Push support', async ({ browser, pc }) => {
  const deviceName = `e2e-chat-c3-nosupp-${Date.now()}`;
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 390, height: 844 },
  });
  await context.addInitScript(() => {
    Reflect.deleteProperty(window, 'PushManager');
    if ('PushManager' in window) {
      Object.defineProperty(window, 'PushManager', { value: undefined, configurable: true });
    }
  });
  const page = await context.newPage();

  try {
    const codeRes = await pc.post('/trpc/pairing.createCode', {
      data: { scope: 'owner-desk' },
      headers: { 'content-type': 'application/json' },
    });
    expect(codeRes.ok()).toBe(true);
    const code = (await codeRes.json()).result.data.code;

    await page.goto('/chat');
    await page.getByLabel('Codice').fill(code);
    await page.getByLabel('Nome del dispositivo').fill(deviceName);
    await page.getByRole('button', { name: 'Abbina' }).click();

    await expect(page.getByRole('heading', { level: 1, name: 'Hub' })).toBeVisible();
    await expect(page.getByRole('switch', { name: 'Notifiche' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Hub' })).toHaveCount(0);

    await page.goto('/desk/settings');
    await expect(page.getByText("Per ricevere le notifiche apri Hub dall'icona sulla schermata Home.")).toBeVisible();
    await expect(page.getByRole('switch', { name: 'Notifiche' })).toHaveCount(0);
  } finally {
    await revokeDevices(pc, deviceName);
    await context.close();
  }
});

test('C3: Impostazioni shows an error, not a lasting loading line, when push.status fails', async ({ browser, pc }) => {
  const deviceName = `e2e-chat-c3-err-${Date.now()}`;
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  // Every tRPC URL: a batch can carry push.status after any other procedure.
  await page.route('**/trpc/*', async (route, request) => {
    const names = decodeURIComponent(new URL(request.url()).pathname.replace('/trpc/', '')).split(',');
    if (!names.includes('push.status')) return route.fallback();
    let real: unknown;
    try {
      real = await (await route.fetch()).json();
    } catch {
      return route.abort().catch(() => undefined);
    }
    const results = Array.isArray(real) ? real : [];
    const failed = {
      error: { message: 'Internal server error', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR' } },
    };
    return route
      .fulfill({ status: 500, json: names.map((name, i) => (name === 'push.status' ? failed : results[i])) })
      .catch(() => undefined);
  });

  try {
    const codeRes = await pc.post('/trpc/pairing.createCode', {
      data: { scope: 'owner-desk' },
      headers: { 'content-type': 'application/json' },
    });
    expect(codeRes.ok()).toBe(true);
    const code = (await codeRes.json()).result.data.code;

    await page.goto('/chat');
    await page.getByLabel('Codice').fill(code);
    await page.getByLabel('Nome del dispositivo').fill(deviceName);
    await page.getByRole('button', { name: 'Abbina' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Hub' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Hub' })).toHaveCount(0);

    await page.goto('/desk/settings');
    await expect(page.getByText('Stato delle notifiche non disponibile.')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('Caricamento conversazione')).toHaveCount(0);
    await expect(page.getByRole('switch', { name: 'Notifiche' })).toHaveCount(0);
  } finally {
    await revokeDevices(pc, deviceName);
    await context.close();
  }
});

async function latestHistoryEntry(pc: APIRequestContext): Promise<{ request?: string; status?: string } | null> {
  const res = await pc.get('/trpc/assistant.history');
  expect(res.ok()).toBe(true);
  const body: unknown = await res.json();
  if (!isRecord(body) || !isRecord(body.result) || !Array.isArray(body.result.data)) return null;
  const first: unknown = body.result.data[0];
  if (!isRecord(first)) return null;
  return {
    request: typeof first.request === 'string' ? first.request : undefined,
    status: typeof first.status === 'string' ? first.status : undefined,
  };
}

async function pairPhoneAssistant(browser: Browser, pc: APIRequestContext, deviceName: string) {
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  const codeRes = await pc.post('/trpc/pairing.createCode', {
    data: { scope: 'owner-desk' },
    headers: { 'content-type': 'application/json' },
  });
  expect(codeRes.ok()).toBe(true);
  const code = (await codeRes.json()).result.data.code;
  await page.goto('/chat');
  await page.getByLabel('Codice').fill(code);
  await page.getByLabel('Nome del dispositivo').fill(deviceName);
  await page.getByRole('button', { name: 'Abbina' }).click();
  await expect(page.getByPlaceholder('Chiedi a Hub')).toBeVisible();
  return { context, page };
}

test('A1: /desk/assistant renders bold, lists, and line breaks while leaving scripts and links as text', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Markdown ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhoneAssistant(browser, pc, deviceName);

  try {
    await page.getByPlaceholder('Chiedi a Hub').fill('mostra un elenco formattato');
    await page.getByRole('button', { name: 'Invia' }).click();

    const answer = page
      .locator('main div')
      .filter({ has: page.locator('> p > strong', { hasText: 'Riepilogo rapido' }) })
      .first();
    await expect(answer.locator('strong', { hasText: 'Riepilogo rapido' })).toBeVisible();
    await expect(answer.locator('strong', { hasText: 'grassetto' })).toBeVisible();
    await expect(answer.locator('p br')).toHaveCount(2);
    await expect(answer.locator('ol > li')).toHaveCount(2);
    await expect(answer.locator('ul > li')).toHaveCount(2);
    await expect(answer.getByText('Voce con [esempio](https://example.com)')).toBeVisible();
    await expect(answer.getByText('Testo sicuro: <script>alert(1)</script>')).toBeVisible();
    await expect(answer).not.toContainText('**');
    await expect(answer.locator('a')).toHaveCount(0);
    await expect(answer.locator('script')).toHaveCount(0);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('B1: leaving /desk/assistant keeps a slow turn running and shows Risposta pronta on PhonePill', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone SlowTurn ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhoneAssistant(browser, pc, deviceName);

  try {
    await page.getByPlaceholder('Chiedi a Hub').fill('risposta lenta');
    await page.getByRole('button', { name: 'Invia' }).click();

    const pill = page.locator('nav[aria-label="Zone"]');
    await pill.getByRole('button', { name: 'Cambia pagina: Assistente' }).click();
    const sheet = page.getByRole('dialog', { name: 'Pagine' });
    await expect(sheet).toBeVisible();
    await sheet.getByRole('link', { name: 'Home' }).click();
    await expect(page).toHaveURL(/\/desk\/?$/);

    const assistantPillLink = pill.locator('a[href="/desk/assistant"]');
    await expect(assistantPillLink).toContainText('Risposta pronta', { timeout: 10_000 });
    await assistantPillLink.click();
    await expect(page).toHaveURL(/\/desk\/assistant/);
    await expect(page.getByText('Risposta arrivata in background.')).toBeVisible();

    const latest = await latestHistoryEntry(pc);
    expect(latest).toEqual({ request: 'risposta lenta', status: 'answered' });
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('C1: phone voice records a clip, transcribes on the fake PC, fills the field, and disables with PC off', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Voice ${Date.now()}`;
  const screenshotDir = process.env.C1_SCREENSHOT_DIR;
  let nodeModified = false;
  nodeModified = true;
  await setNode(pc, { online: true });
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post(`${SERVER_URL}/__fake/voice`, {
    data: { missing: false, silence: false, text: 'apri calendario di domani', delay: 50 },
  });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhoneAssistant(browser, pc, deviceName);

  try {
    const startMic = page.getByRole('button', { name: 'Parla', exact: true });
    await expect(startMic).toBeEnabled();
    await startMic.click();

    const stopMic = page.getByRole('button', { name: 'Ferma registrazione', exact: true });
    await expect(stopMic).toBeVisible();
    if (screenshotDir) {
      await page.screenshot({ path: `${screenshotDir}/c1-recording.png` });
    }
    // Wait long enough for MediaRecorder to emit audio frames on a 250 ms timeslice.
    await page.waitForTimeout(450);
    await stopMic.click();

    const composer = page.getByPlaceholder('Chiedi a Hub');
    await expect(composer).toHaveValue('apri calendario di domani', { timeout: 10_000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow).toBe(false);
    if (screenshotDir) {
      await page.screenshot({ path: `${screenshotDir}/c1-transcribed.png` });
    }

    await setNode(pc, { online: false });
    await page.reload();
    const offlineMic = page.getByRole('button', { name: 'Serve il PC acceso', exact: true });
    await expect(offlineMic).toBeVisible();
    await expect(offlineMic).toBeDisabled();
    if (screenshotDir) {
      await page.screenshot({ path: `${screenshotDir}/c1-pc-offline.png` });
    }
  } finally {
    await revokeDevices(pc, deviceName).catch(() => {});
    if (nodeModified) {
      await setNode(pc, { reset: true }).catch(() => {});
    }
    await pc.post(`${SERVER_URL}/__fake/voice`, { data: { text: '' } }).catch(() => {});
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('B1 (212): follow-up row appears under latest answer at 390x844, persists on reload, sends on tap, and clears when sending another message', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Seguito ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhoneAssistant(browser, pc, deviceName);

  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByPlaceholder('Chiedi a Hub').fill('come funziona il seguito?');
    await page.getByRole('button', { name: 'Invia' }).click();

    await expect(page.getByText('Posso già preparare le bozze per le risposte.')).toBeVisible();
    await expect(page.getByText('SEGUITO:')).toHaveCount(0);

    const followUpButton = page.getByRole('button', { name: 'Sì, preparamele', exact: true });
    await expect(followUpButton).toBeVisible();

    await page.reload();
    await expect(page.getByRole('button', { name: 'Sì, preparamele', exact: true })).toBeVisible();

    const shotsDir = process.env.HUB_E2E_SHOTS;
    if (shotsDir) {
      await page.screenshot({ path: `${shotsDir}/phone-seguito.png` });
    }

    await page.getByRole('button', { name: 'Sì, preparamele', exact: true }).click();
    await expect(page.getByText('Bozze pronte.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sì, preparamele', exact: true })).toHaveCount(0);

    await page.getByPlaceholder('Chiedi a Hub').fill('come funziona il seguito?');
    await page.getByRole('button', { name: 'Invia' }).click();
    await expect(page.getByRole('button', { name: 'Sì, preparamele', exact: true })).toBeVisible();

    await page.getByPlaceholder('Chiedi a Hub').fill('come funziona Hub?');
    await page.getByRole('button', { name: 'Invia' }).click();
    await expect(page.getByText('Hub controlla il PC dalla scrivania o dal telefono.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sì, preparamele', exact: true })).toHaveCount(0);
    await page.getByPlaceholder('Chiedi a Hub').fill('come funzionano tre seguiti?');
    await page.getByRole('button', { name: 'Invia' }).click();
    await expect(page.getByText('Ecco tre strade.')).toBeVisible();
    await expect(page.getByText('SEGUITO:')).toHaveCount(0);
    const rows = ['Sì, preparamele', 'come funziona Hub?', 'Mostrami le bozze pronte per le risposte di questa'].map(
      (name) => page.getByRole('button', { name, exact: true }),
    );
    for (const row of rows) await expect(row).toBeVisible();
    await page.reload();
    for (const row of rows) await expect(row).toBeVisible();
    if (shotsDir) await page.screenshot({ path: `${shotsDir}/phone-seguito-tre.png` });
    await rows[1]?.click();
    await expect(page.getByText('Hub controlla il PC dalla scrivania o dal telefono.')).toHaveCount(2);
    for (const row of [rows[0], rows[2]]) await expect(row ?? page).toHaveCount(0);
  } finally {
    await revokeDevices(pc, deviceName).catch(() => {});
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('A1/A2 (213): thinking trace shows running state, folds to module names on /chat 390x844, opens steps & inline result, and keeps failure open', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Traccia ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhoneAssistant(browser, pc, deviceName);

  try {
    await page.setViewportSize({ width: 390, height: 844 });

    await page.getByPlaceholder('Chiedi a Hub').fill('controlla calendario e post-it');
    await page.getByRole('button', { name: 'Invia' }).click();

    await expect(page.getByRole('button', { name: 'In corso', exact: true })).toBeVisible();
    await expect(page.getByText("In calendario non ci sono impegni e c'è un post-it aperto.")).toBeVisible();

    const traceToggle = page.getByRole('button', { name: 'Calendario, Post-it', exact: true });
    await expect(traceToggle).toBeVisible();
    await expect(traceToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByText('Calendario e turni')).not.toBeVisible();
    await expect(page.getByText('Post-it aperti')).not.toBeVisible();

    const shotsDir = process.env.HUB_E2E_SHOTS;
    if (shotsDir) {
      await page.screenshot({ path: `${shotsDir}/phone-strumenti-folded.png` });
    }

    await traceToggle.click();
    await expect(traceToggle).toHaveAttribute('aria-expanded', 'true');
    const firstStepButton = page.getByRole('button', { name: 'Calendario e turni', exact: true });
    await expect(firstStepButton).toBeVisible();
    await expect(page.getByRole('button', { name: 'Post-it aperti', exact: true })).toBeVisible();

    await firstStepButton.click();
    await expect(firstStepButton).toHaveAttribute('aria-expanded', 'true');

    if (shotsDir) {
      await page.screenshot({ path: `${shotsDir}/phone-strumenti-open.png` });
    }

    await page.reload();
    await expect(page.getByRole('button', { name: 'Calendario, Post-it', exact: true })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await page.getByRole('button', { name: 'Calendario, Post-it', exact: true }).click();
    await expect(page.getByText('Calendario', { exact: true }).last()).toBeVisible();

    await page.getByPlaceholder('Chiedi a Hub').fill('controlla calendario e audio rotto');
    await page.getByRole('button', { name: 'Invia' }).click();

    const failedToggle = page.getByRole('button', { name: 'Calendario, Audio non riuscito', exact: true });
    await expect(failedToggle).toBeVisible();
    await expect(failedToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('button', { name: 'Seleziona uscita audio' })).toBeVisible();

    if (shotsDir) {
      await page.screenshot({ path: `${shotsDir}/phone-strumenti-fail.png` });
    }

    for (const machinePath of ['calendar.range', 'notes.open', 'audio.setOutput', 'assistant.ask']) {
      await expect(page.getByText(machinePath)).toHaveCount(0);
    }
    const threadText = await page.locator('main').innerText();
    expect(threadText).not.toMatch(/\b\d+\s*ms\b/);
    expect(threadText).not.toMatch(/\b\d+\.\d+s\b/);
  } finally {
    await revokeDevices(pc, deviceName).catch(() => {});
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('a long conversation scrolls on /desk/assistant at 390x844', async ({ browser, pc }) => {
  const deviceName = `iPhone Scroll ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhoneAssistant(browser, pc, deviceName);

  try {
    const composer = page.getByPlaceholder('Chiedi a Hub');
    for (let turn = 0; turn < 4; turn += 1) {
      await composer.fill('mostra un elenco formattato');
      await page.getByRole('button', { name: 'Invia' }).click();
      await expect(page.locator('strong', { hasText: 'Riepilogo rapido' })).toHaveCount(turn + 1);
    }
    const scroller = page.locator('main div.overflow-y-auto').first();
    const before = await scroller.evaluate((node) => ({
      top: node.scrollTop,
      room: node.scrollHeight - node.clientHeight,
    }));
    expect(before.room).toBeGreaterThan(0);
    await scroller.hover();
    await page.mouse.wheel(0, -2000);
    await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeLessThan(before.top);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('decision 6: /desk/assistant and /desk pill composer textareas do not clip their placeholder on phone', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Composer ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  const { context, page } = await pairPhoneAssistant(browser, pc, deviceName);

  try {
    for (const url of ['/desk/assistant', '/desk/assistant?tab=inbox']) {
      await page.goto(url);
      const composer =
        url === '/desk/assistant?tab=inbox'
          ? page.locator('nav[aria-label="Zone"]').getByPlaceholder('Chiedi a Hub')
          : page.getByPlaceholder('Chiedi a Hub');
      await expect(composer).toBeVisible();
      const metrics = await composer.evaluate((node) => {
        const style = getComputedStyle(node);
        return {
          lineHeight: Number.parseFloat(style.lineHeight),
          fontSize: Number.parseFloat(style.fontSize),
          paddingTop: Number.parseFloat(style.paddingTop),
          scrollTop: node.scrollTop,
          scrollHeight: node.scrollHeight,
          clientHeight: node.clientHeight,
        };
      });
      expect(metrics.lineHeight, url).toBeGreaterThanOrEqual(metrics.fontSize);
      expect(metrics.paddingTop, url).toBeGreaterThanOrEqual(8);
      expect(metrics.scrollTop, url).toBe(0);
      expect(metrics.scrollHeight, url).toBeLessThanOrEqual(metrics.clientHeight + 1);
    }
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('an answer that searched Hub lists the records it used, and a tap opens one', async ({ page, pc }) => {
  const added = await pc.post('/trpc/calendar.add', {
    data: { title: 'Dentista Ferri', day: '2027-01-08', start: '15:30' },
  });
  expect(added.ok()).toBe(true);
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/chat');
    await page.getByPlaceholder('Chiedi a Hub').fill('quando ho il dentista?');
    await page.getByRole('button', { name: 'Invia' }).click();
    const row = page.getByRole('link', { name: 'Dentista Ferri Calendario · 08/01/2027' });
    await expect(page.getByText('Trovato in Hub')).toBeVisible();
    await expect(row).toBeVisible();

    await page.reload();
    await expect(row).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('sources-phone.png') });

    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await dockOf(page).getByRole('button', { name: 'Assistente', exact: true }).click();
    await expect(row).toBeVisible();
    await settled(page);
    await page.screenshot({ path: test.info().outputPath('sources-desk.png') });

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/chat');
    await row.click();
    await expect(page).toHaveURL(/\/desk\/calendar\?day=2027-01-08/);
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('an answer from the web names its site and opens the page in its own window', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  try {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/chat');
    await page.getByPlaceholder('Chiedi a Hub').fill('a che ora apre il museo di prova?');
    await page.getByRole('button', { name: 'Invia' }).click();
    const row = page.getByRole('link', { name: 'Museo di prova: orari e biglietti museo.example · 08/11/2026' });
    await expect(page.getByText('Trovato sul web')).toBeVisible();
    await expect(row).toHaveAttribute('href', 'https://museo.example/orari');
    await expect(row).toHaveAttribute('target', '_blank');
    await expect(row).toHaveAttribute('rel', 'noopener noreferrer');
    await settled(page);
    await page.screenshot({ path: test.info().outputPath('web-phone.png') });

    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await dockOf(page).getByRole('button', { name: 'Assistente', exact: true }).click();
    await expect(row).toBeVisible();
    await settled(page);
    await page.screenshot({ path: test.info().outputPath('web-desk.png') });
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('the phone prompt keeps only Send while writing, grows without cutting a line and gives the controls back', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Prompt ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhoneAssistant(browser, pc, deviceName);
  try {
    const field = page.getByPlaceholder('Chiedi a Hub');
    const box = page.locator('[data-phone-composer]');
    const pages = page.getByRole('button', { name: /^Cambia pagina/ });
    const mic = page.getByRole('button', { name: 'Parla', exact: true });
    const send = page.getByRole('button', { name: 'Invia', exact: true });
    const height = async () => (await box.boundingBox())?.height ?? 0;
    const rest = await height();
    await expect(pages).toBeVisible();
    await expect(mic).toBeVisible();
    await expect(send).toHaveCount(0);

    await field.click();
    await page.keyboard.type('Che ho domani?');
    await expect(send).toBeEnabled();
    await expect(pages).toHaveCount(0);
    await expect(mic).toHaveCount(0);
    expect(await height()).toBe(rest);

    await field.fill('Domani mattina ricordami di chiamare il gommista e di segnare la risposta nel calendario');
    // Every line is inside the field, and the field stops where the row of Send starts.
    await expect
      .poll(async () => {
        const [text, button] = [await field.boundingBox(), await send.boundingBox()];
        return text && button ? Math.round(button.y - text.y - text.height) : null;
      })
      .toBe(0);
    expect(await field.evaluate((node) => node.scrollHeight - node.clientHeight)).toBe(0);
    expect((await field.boundingBox())?.width).toBe((await box.boundingBox())?.width);

    // A draft left in the field does not lock the page: with the keyboard closed the chip is back.
    await field.blur();
    await expect(pages).toBeVisible();
    await field.focus();

    await field.fill('una riga\n'.repeat(12));
    await expect.poll(() => field.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    expect(await height()).toBeLessThan(260);

    await field.fill('come funziona Hub?');
    await send.click();
    await expect(field).toHaveValue('');
    await expect(mic).toBeVisible();
    await expect(pages).toBeVisible();
    await expect.poll(height).toBe(rest);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('a question left open for days is dated on the page and does not take the next message as its answer', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Giorni ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhoneAssistant(browser, pc, deviceName);
  try {
    const field = page.getByPlaceholder('Chiedi a Hub');
    const send = page.getByRole('button', { name: 'Invia', exact: true });
    await field.fill('prepara la scrivania');
    await send.click();
    await expect(page.getByText('Quale uscita audio vuoi usare?')).toBeVisible();

    // The same conversation, read three days later.
    const past = new Date(Date.now() - 3 * 86_400_000).toISOString();
    await page.route('**/trpc/*assistant.conversation*', async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replaceAll(/"startedAt":"[^"]+"/g, `"startedAt":"${past}"`);
      await route.fulfill({ response, body }).catch(() => undefined);
    });
    await page.reload();
    const day = new Intl.DateTimeFormat('it-IT', { weekday: 'long', day: 'numeric', month: 'long' });
    await expect(page.getByText(day.format(new Date(past)), { exact: true })).toBeVisible();

    await field.fill('come funziona Hub?');
    await send.click();
    await expect(page.getByText('Hub controlla il PC dalla scrivania o dal telefono.')).toBeVisible();
    const { turns } = (await (await pc.get('/trpc/assistant.conversation')).json()).result.data;
    expect(turns).toMatchObject([
      { request: 'prepara la scrivania', status: 'clarification', reply: null },
      { request: 'come funziona Hub?', status: 'answered' },
    ]);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('the chat follows a prompt that grows before the scroll to the last message is reported', async ({
  browser,
  pc,
}) => {
  const deviceName = `iPhone Segue ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhoneAssistant(browser, pc, deviceName);
  try {
    await page.setViewportSize({ width: 390, height: 460 });
    const answers = page.getByText('Hub controlla il PC dalla scrivania o dal telefono.');
    for (const count of [1, 2, 3, 4]) {
      await page.getByPlaceholder('Chiedi a Hub').fill('come funziona Hub?');
      await page.getByRole('button', { name: 'Invia', exact: true }).click();
      await expect(answers).toHaveCount(count);
    }
    // The streamed answer gives way to the saved one, which can be copied: measure once that is done.
    await expect(page.getByRole('button', { name: 'Copia la risposta', exact: true })).toHaveCount(4);
    const chat = page.locator('.overflow-y-auto').filter({ has: answers });
    // How far from the end the chat rests once the prompt has grown, after a scroll of `delta` from the end.
    const restAfter = (delta: number, sameFrame: boolean) =>
      chat.evaluate(
        async (scroller, { delta, sameFrame }) => {
          const frames = async () => {
            for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
            // Out of the frame: from here the scroll event comes before the resize, as it does while typing.
            await new Promise((resolve) => setTimeout(resolve));
          };
          const extra = (value: string) => document.documentElement.style.setProperty('--phone-pill-extra', value);
          extra('0px');
          scroller.scrollTop = scroller.scrollHeight;
          await frames();
          scroller.scrollTop -= delta;
          await frames();
          if (sameFrame) scroller.scrollTop = scroller.scrollHeight;
          extra('90px');
          await frames();
          return Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight);
        },
        { delta, sameFrame },
      );
    expect(await restAfter(10, true)).toBeLessThanOrEqual(1);
    // Scrolled up by the owner: the chat stays where they are reading.
    expect(await restAfter(120, false)).toBeGreaterThan(120);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('the last message stays above the phone prompt while it grows', async ({ browser, pc }) => {
  const deviceName = `iPhone Fondo ${Date.now()}`;
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
  const { context, page } = await pairPhoneAssistant(browser, pc, deviceName);
  try {
    await page.setViewportSize({ width: 390, height: 460 });
    const field = page.getByPlaceholder('Chiedi a Hub');
    const answers = page.getByText('Hub controlla il PC dalla scrivania o dal telefono.');
    for (const count of [1, 2, 3, 4]) {
      await field.fill('come funziona Hub?');
      await page.getByRole('button', { name: 'Invia', exact: true }).click();
      await expect(answers).toHaveCount(count);
    }
    await field.fill('una riga\n'.repeat(4));
    await expect
      .poll(async () => {
        const [answer, nav] = [
          await answers.last().boundingBox(),
          await page.locator('nav[aria-label="Zone"]').boundingBox(),
        ];
        return answer && nav ? answer.y + answer.height < nav.y : null;
      })
      .toBe(true);
  } finally {
    await revokeDevices(pc, deviceName);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await context.close();
  }
});

test('298 A: copy button copies raw reply without sources, skips empty turns, and announces errors', async ({
  context,
  page,
  pc,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const added = await pc.post('/trpc/calendar.add', {
    data: { title: 'Dentista Verdi', day: '2027-01-08', start: '15:30' },
  });
  expect(added.ok()).toBe(true);
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await page.goto('/chat');
    const composer = page.getByPlaceholder('Chiedi a Hub');
    const send = page.getByRole('button', { name: 'Invia', exact: true });

    // 1. Formatted markdown reply: copies the raw text as written.
    await composer.fill('mostra un elenco formattato');
    await send.click();
    await expect(page.locator('strong', { hasText: 'Riepilogo rapido' })).toBeVisible();

    const copyButtons = page.getByRole('button', { name: 'Copia la risposta', exact: true });
    await expect(copyButtons).toHaveCount(1);
    await copyButtons.first().click();

    await expect(page.getByRole('status').filter({ hasText: 'Copiata' })).toBeVisible();
    const expectedMarkdown =
      '**Riepilogo rapido**\nPrima riga\nSeconda riga\n\n1. Primo passo in **grassetto**\n2. Secondo passo\n\n- Voce con [esempio](https://example.com)\n- Testo sicuro: <script>alert(1)</script>';
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expectedMarkdown);

    // 2. Reply with sources: copies only turn.outcome, never the sources section.
    await composer.fill('quando ho il dentista?');
    await send.click();
    await expect(page.getByText('Trovato in Hub')).toBeVisible();
    await expect(copyButtons).toHaveCount(2);

    const convRes = await pc.get('/trpc/assistant.conversation');
    expect(convRes.ok()).toBe(true);
    const convBody: unknown = await convRes.json();
    const turns =
      isRecord(convBody) &&
      isRecord(convBody.result) &&
      isRecord(convBody.result.data) &&
      Array.isArray(convBody.result.data.turns)
        ? convBody.result.data.turns
        : [];
    const secondOutcome =
      turns.length >= 2 && isRecord(turns[1]) && typeof turns[1].outcome === 'string' ? turns[1].outcome : '';
    expect(secondOutcome.length).toBeGreaterThan(0);

    await copyButtons.nth(1).click();
    const copiedWithSources = await page.evaluate(() => navigator.clipboard.readText());
    expect(copiedWithSources).toBe(secondOutcome);
    expect(copiedWithSources).not.toContain('Trovato in Hub');

    // 3. Turn with no reply text (clarification): no copy button is rendered under it.
    await composer.fill('prepara la scrivania');
    await send.click();
    await expect(page.getByRole('paragraph').filter({ hasText: 'Quale uscita audio vuoi usare?' })).toBeVisible();
    await expect(copyButtons).toHaveCount(2);

    // Decision 6: copy only, no regenerate / thumbs / read aloud buttons.
    for (const forbidden of [/rigenera/i, /pollice|mi piace|non mi piace/i, /ascolta|leggi/i]) {
      await expect(page.getByRole('button', { name: forbidden })).toHaveCount(0);
    }

    // 4. Clipboard refusal is announced to screen readers.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: () => Promise.reject(new Error('Permission denied')) },
        configurable: true,
      });
    });
    await copyButtons.first().click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Non riesco a copiare. Seleziona il testo a mano.' }),
    ).toBeVisible();

    // 5. Missing navigator.clipboard is also announced to screen readers.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: undefined,
        configurable: true,
      });
    });
    await copyButtons.nth(1).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Non riesco a copiare. Seleziona il testo a mano.' }),
    ).toHaveCount(2);
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
  }
});

test('298 A: copy button reveals on hover/focus without shifting layout on desk and stays visible on touch', async ({
  browser,
  context,
  page,
  pc,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  const deviceName = `iPhone Copy ${Date.now()}`;
  const phoneContext = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 375, height: 812 },
    hasTouch: true,
  });
  await phoneContext.grantPermissions(['clipboard-read', 'clipboard-write']);
  const phonePage = await phoneContext.newPage();
  try {
    // Seed a two-turn conversation on desktop first.
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await dockOf(page).getByRole('button', { name: 'Assistente', exact: true }).click();
    const panel = page.getByRole('complementary', { name: 'Assistente' });
    const composer = panel.getByPlaceholder('Chiedi a Hub');
    const send = panel.getByRole('button', { name: 'Invia', exact: true });

    await composer.fill('come funziona Hub?');
    await send.click();
    await expect(panel.getByText('Hub controlla il PC dalla scrivania o dal telefono.')).toBeVisible();
    await composer.fill('Sì, preparamele');
    await send.click();
    await expect(panel.getByText('Bozze pronte.')).toBeVisible();

    const firstCopy = panel.getByRole('button', { name: 'Copia la risposta', exact: true }).first();
    const secondAnswer = panel.getByText('Bozze pronte.');
    await expect(firstCopy).toBeAttached();

    // Move pointer away from the turn so rest state is unhovered and unfocused.
    await page.mouse.move(10, 10);
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });

    await expect.poll(() => firstCopy.evaluate((el) => getComputedStyle(el).opacity)).toBe('0');
    const copyBoxRest = await firstCopy.boundingBox();
    const secondBoxRest = await secondAnswer.boundingBox();
    expect(copyBoxRest).not.toBeNull();
    expect(secondBoxRest).not.toBeNull();

    // Hover over the first reply reveals the button without moving anything.
    await panel.getByText('Hub controlla il PC dalla scrivania o dal telefono.').hover();
    await expect.poll(() => firstCopy.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
    const copyBoxHover = await firstCopy.boundingBox();
    const secondBoxHover = await secondAnswer.boundingBox();
    expect(copyBoxHover).toEqual(copyBoxRest);
    expect(secondBoxHover).toEqual(secondBoxRest);

    const shotsDir = process.env.HUB_E2E_SHOTS;
    if (shotsDir) {
      await settled(page);
      await page.screenshot({ path: `${shotsDir}/desk-dark-hover.png` });
    }

    // Leaving hover hides it again.
    await page.mouse.move(10, 10);
    await expect.poll(() => firstCopy.evaluate((el) => getComputedStyle(el).opacity)).toBe('0');

    // Keyboard focus reveals the button and Enter copies the reply.
    await firstCopy.focus();
    await expect(firstCopy).toBeFocused();
    await expect.poll(() => firstCopy.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
    await page.keyboard.press('Enter');
    await expect(panel.getByRole('status').filter({ hasText: 'Copiata' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      'Hub controlla il PC dalla scrivania o dal telefono.',
    );

    if (shotsDir) {
      // Capture desk light theme too.
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-theme', 'paper');
        document.documentElement.setAttribute('data-theme-mode', 'light');
      });
      await settled(page);
      await page.screenshot({ path: `${shotsDir}/desk-light-copied.png` });
    }

    // Touch (phone): always visible without hover or focus.
    const codeRes = await pc.post('/trpc/pairing.createCode', {
      data: { scope: 'owner-desk' },
      headers: { 'content-type': 'application/json' },
    });
    expect(codeRes.ok()).toBe(true);
    const code = (await codeRes.json()).result.data.code;
    await phonePage.goto('/chat');
    await phonePage.getByLabel('Codice').fill(code);
    await phonePage.getByLabel('Nome del dispositivo').fill(deviceName);
    await phonePage.getByRole('button', { name: 'Abbina' }).click();
    await expect(phonePage.getByText('Hub controlla il PC dalla scrivania o dal telefono.')).toBeVisible();

    const phoneCopy = phonePage.getByRole('button', { name: 'Copia la risposta', exact: true }).first();
    await expect(phoneCopy).toBeVisible();
    await expect.poll(() => phoneCopy.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
    const phoneCopyBox = await phoneCopy.boundingBox();
    expect(phoneCopyBox?.width).toBeGreaterThanOrEqual(44);
    expect(phoneCopyBox?.height).toBeGreaterThanOrEqual(44);

    if (shotsDir) {
      await phonePage.screenshot({ path: `${shotsDir}/phone-dark.png` });
      await phonePage.evaluate(() => {
        document.documentElement.setAttribute('data-theme', 'paper');
        document.documentElement.setAttribute('data-theme-mode', 'light');
      });
      await phonePage.waitForTimeout(250);
      await phonePage.screenshot({ path: `${shotsDir}/phone-light.png` });
    }
  } finally {
    await revokeDevices(pc, deviceName).catch(() => {});
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await phoneContext.close();
  }
});
