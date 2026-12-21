import { dockOf, paletteField, settled } from './dock.ts';
import { expect, test, type APIRequestContext } from './fixtures.ts';
import { revokeDevices } from './desktop.ts';
import { PHONE_URL, SERVER_URL } from './hosts.ts';
import { addProposal } from './proposal.ts';
import { voiceEnabled } from './voice.ts';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

async function readSystemCalls(pc: APIRequestContext): Promise<unknown[]> {
  const res = await pc.get(`${SERVER_URL}/__fake/system`);
  expect(res.ok()).toBe(true);
  const body: unknown = await res.json();
  return isRecord(body) && Array.isArray(body.calls) ? body.calls : [];
}

test('A5: desk Assistente panel shares /chat conversation across pages and continues palette/voice turns', async ({
  browser,
  page,
  pc,
}) => {
  test.slow();
  const deviceName = `iPhone Panel ${Date.now()}`;
  const phoneContext = await browser.newContext({
    baseURL: PHONE_URL,
    viewport: { width: 390, height: 844 },
  });
  const phonePage = await phoneContext.newPage();

  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });

  try {
    // 1. Pair phone browser on /chat as owner-desk and send turn 1.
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
    await expect(phonePage.getByPlaceholder('Chiedi a Hub')).toBeVisible();

    await phonePage.getByPlaceholder('Chiedi a Hub').fill('segna compra il latte');
    await phonePage.getByRole('button', { name: 'Invia' }).click();
    await addProposal(phonePage, 'Aggiungi post-it', 'compra il latte');

    // 2. Open /desk at 4K: Assistente chip opens 560px glass panel with phone turn 1, dock shifts left, page stays mounted.
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await expect(page.getByRole('heading', { name: 'Panoramica', exact: true })).toBeVisible();

    const dock = dockOf(page);
    const chip = dock.getByRole('button', { name: 'Assistente', exact: true });
    await expect(chip).toBeVisible();
    await chip.click();

    const panel = page.getByRole('complementary', { name: 'Assistente' });
    await expect(panel).toBeVisible();
    const panelTabs = panel.getByRole('tablist', { name: 'Assistente' });
    await expect(panelTabs).toBeVisible();
    await expect(panelTabs.getByRole('tab', { name: 'Chat' })).toBeVisible();
    await expect(panelTabs.getByRole('tab', { name: /Inbox/ })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Nuova conversazione', exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Chiudi', exact: true })).toBeVisible();
    await expect(panel.getByText('Ho preparato la proposta.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Panoramica', exact: true })).toBeVisible();
    await expect(panel.getByPlaceholder('Chiedi a Hub')).toBeFocused();

    await settled(page);
    const panelBox4k = (await panel.boundingBox())!;
    const dockBox4k = (await dock.boundingBox())!;
    const dockPill4k = (await dock.locator('> div').boundingBox())!;
    expect(Math.round(panelBox4k.width)).toBe(560);
    expect(dockBox4k.x + dockBox4k.width).toBeLessThan(panelBox4k.x);
    expect(dockPill4k.x + dockPill4k.width).toBeLessThan(panelBox4k.x);

    // 3. Escape closes panel and returns focus to Assistente chip.
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(chip).toBeFocused();

    // 4. Open from a second desk page (/desk/media), verify 420px width at 1440, and continue conversation.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/desk/media');
    await expect(page.getByRole('heading', { name: 'Media', exact: true })).toBeVisible();
    await chip.click();
    await expect(panel).toBeVisible();
    await expect(panel.getByText('Ho preparato la proposta.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Media', exact: true })).toBeVisible();

    await settled(page);
    const panelBox1440 = (await panel.boundingBox())!;
    const dockBox1440 = (await dock.boundingBox())!;
    expect(Math.round(panelBox1440.width)).toBe(420);
    expect(dockBox1440.x + dockBox1440.width).toBeLessThan(panelBox1440.x);

    await panel.getByPlaceholder('Chiedi a Hub').fill('segna quanto ho chiesto prima');
    await panel.getByRole('button', { name: 'Invia' }).click();
    await addProposal(panel, 'Aggiungi post-it', 'Prima: segna compra il latte');

    // Regression: Escape on /desk/media closes the panel rather than folding the default-expanded Media dock.
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(chip).toBeFocused();
    await chip.click();
    await expect(panel).toBeVisible();

    await phonePage.reload();
    await expect(phonePage.getByText('Ho preparato la proposta.')).toHaveCount(2);

    // 5. Inline danger confirmation inside panel (no duplicate modal).
    const beforeCalls = (await readSystemCalls(pc)).length;
    await panel.getByPlaceholder('Chiedi a Hub').fill('spegni il pc');
    await panel.getByRole('button', { name: 'Invia' }).click();
    await expect(panel.getByRole('button', { name: 'Tieni premuto per confermare' })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Richiesta di conferma' })).toHaveCount(0);
    await panel.getByRole('button', { name: 'Annulla', exact: true }).click();
    await expect(panel.getByText('Annullato', { exact: true }).first()).toBeVisible();
    expect((await readSystemCalls(pc)).slice(beforeCalls)).toEqual([]);

    // 6. Close panel, ask in Command Palette, then click "Apri l'Assistente" to view it in the same thread.
    await panel.getByRole('button', { name: 'Chiudi', exact: true }).click();
    await expect(panel).toHaveCount(0);

    await page.keyboard.press('Control+k');
    const field = paletteField(dock);
    await field.fill('segna prendi il pane');
    await dock.getByRole('option', { name: 'Chiedi a Hub: «segna prendi il pane»' }).click();
    await expect(dock.getByText('Ho preparato la proposta.')).toBeVisible();
    await dock.getByRole('button', { name: "Apri l'Assistente", exact: true }).click();

    await expect(field).toHaveCount(0);
    await expect(panel).toBeVisible();
    await addProposal(panel, 'Aggiungi post-it', 'prendi il pane');

    // 7. Voice turn lands in the same conversation and offers "Apri l'Assistente".
    await panel.getByRole('button', { name: 'Chiudi', exact: true }).click();
    await voiceEnabled(pc, true);
    await pc.post(`${SERVER_URL}/__fake/voice`, { data: { text: 'segna chiama marco', delay: 50 } });
    await page.reload();
    await expect(dock.getByRole('button', { name: 'Parla a Hub', exact: true })).toBeVisible();
    await dock.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
    const voiceDialog = page.getByRole('dialog', { name: 'Parla a Hub' });
    await expect(voiceDialog.getByText('Ho preparato la proposta.')).toBeVisible();
    await voiceDialog.getByRole('button', { name: "Apri l'Assistente", exact: true }).click();

    await expect(voiceDialog).toHaveCount(0);
    await expect(panel).toBeVisible();
    await addProposal(panel, 'Aggiungi post-it', 'chiama marco');

    // 8. "Nuova conversazione" resets panel context.
    await panel.getByRole('button', { name: 'Nuova conversazione', exact: true }).click();
    await expect(panel.getByText('Chiedi qualcosa a Hub')).toBeVisible();
    await panel.getByPlaceholder('Chiedi a Hub').fill('segna quanto ho chiesto prima');
    await panel.getByRole('button', { name: 'Invia' }).click();
    await addProposal(panel, 'Aggiungi post-it', 'Nessun turno precedente');
  } finally {
    await voiceEnabled(pc, false).catch(() => {});
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
    await revokeDevices(pc, deviceName);
    await phoneContext.close();
  }
});

test('B3: desk dock Assistente chip and panel Inbox tab sync unread count live at 4K', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'clear' } });
  const seedRes = await pc.post(`${SERVER_URL}/__fake/inbox`, {
    data: {
      mode: 'seed',
      items: [
        {
          writer: 'backup',
          title: 'Brief del mattino',
          summary: 'Controllo scadenze e lavori in coda.',
          link: '/desk/system?tab=jobs',
          dedupeKey: `e2e-desk-b3-1-${Date.now()}`,
        },
        {
          writer: 'lavoro',
          title: 'Aggiornamento letto',
          summary: 'Nessuna novità urgente.',
          link: null,
          dedupeKey: `e2e-desk-b3-2-${Date.now()}`,
          readAtMs: Date.now() - 3_600_000,
        },
      ],
    },
  });
  expect(seedRes.ok()).toBe(true);

  try {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await expect(page.getByRole('heading', { name: 'Panoramica', exact: true })).toBeVisible();

    const dock = dockOf(page);
    const unreadChip = dock.getByRole('button', { name: 'Assistente, 1 da leggere', exact: true });
    await expect(unreadChip).toBeVisible();
    await expect(unreadChip).toContainText('1');
    await unreadChip.click();

    const panel = page.getByRole('complementary', { name: 'Assistente' });
    await expect(panel).toBeVisible();
    const inboxTab = panel.getByRole('tab', { name: /Inbox/ });
    await expect(inboxTab).toContainText('1');

    await inboxTab.click();
    await expect(panel.getByRole('button', { name: 'Nuova conversazione' })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Backup, Controllo scadenze e lavori in coda.' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Lavoro, Nessuna novità urgente.' })).toBeVisible();

    await panel.getByRole('button', { name: 'Backup, Controllo scadenze e lavori in coda.' }).click();
    await expect(panel.getByRole('button', { name: "Torna all'inbox", exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Nuova conversazione' })).toHaveCount(0);
    await expect(panel.getByPlaceholder(/^Chiedi a /)).toHaveCount(0);
    await expect(panel.getByText('Controllo scadenze e lavori in coda.')).toBeVisible();

    await expect(dock.getByRole('button', { name: 'Assistente', exact: true })).toBeVisible();
    await panel.getByRole('button', { name: "Torna all'inbox", exact: true }).click();
    await expect(inboxTab).not.toContainText('1');
    await panel.getByRole('button', { name: 'Backup, Controllo scadenze e lavori in coda.' }).click();

    await panel.getByRole('link', { name: 'Apri pagina' }).click();
    await expect(panel).toHaveCount(0);
    await expect(page).toHaveURL(/\/desk\/system\?tab=jobs/);
  } finally {
    await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'clear' } }).catch(() => {});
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

test('A1: desk Assistente panel renders bold, lists, and line breaks while leaving scripts and links as text at 4K', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });

  try {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    const dock = dockOf(page);
    await dock.getByRole('button', { name: 'Assistente', exact: true }).click();

    const panel = page.getByRole('complementary', { name: 'Assistente' });
    await expect(panel).toBeVisible();
    await panel.getByPlaceholder('Chiedi a Hub').fill('mostra un elenco formattato');
    await panel.getByRole('button', { name: 'Invia' }).click();

    const answer = panel.locator('div.break-words').filter({ hasText: 'Riepilogo rapido' }).last();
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
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
  }
});

test('B1: closing Assistente panel or command palette keeps slow turn running and shows dock status at 4K', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });

  try {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    const dock = dockOf(page);
    await dock.getByRole('button', { name: 'Assistente', exact: true }).click();

    // 1. Panel ask -> close with Escape mid-turn -> dock shows "Risposta pronta" -> reopen shows finished answer.
    const panel = page.getByRole('complementary', { name: 'Assistente' });
    await expect(panel).toBeVisible();
    await panel.getByPlaceholder('Chiedi a Hub').fill('risposta lenta');
    await panel.getByRole('button', { name: 'Invia' }).click();

    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);

    const readyChip = dock.getByRole('button', { name: 'Assistente, Risposta pronta', exact: true });
    await expect(readyChip).toBeVisible({ timeout: 10_000 });
    await readyChip.click();
    await expect(panel).toBeVisible();
    await expect(panel.getByText('Risposta arrivata in background.')).toBeVisible();
    expect(await latestHistoryEntry(pc)).toEqual({ request: 'risposta lenta', status: 'answered' });

    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);

    // 2. Command palette ask -> close with Escape mid-turn -> dock shows "Risposta pronta" -> panel shows finished answer.
    await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });
    await page.keyboard.press('Control+k');
    const field = paletteField(dock);
    await expect(field).toBeFocused();
    await field.fill('risposta lenta');
    await dock.getByRole('option', { name: 'Chiedi a Hub: «risposta lenta»' }).click();
    await expect(dock.getByRole('button', { name: 'Assistente, In corso', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(field).toHaveCount(0);

    await expect(readyChip).toBeVisible({ timeout: 10_000 });
    await readyChip.click();
    await expect(panel).toBeVisible();
    await expect(panel.getByText('Risposta arrivata in background.')).toBeVisible();
    expect(await latestHistoryEntry(pc)).toEqual({ request: 'risposta lenta', status: 'answered' });
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
  }
});

test('B1 (212): follow-up row appears in Assistente desk panel at 4K, persists on reload, and sends on click', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });

  try {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    const dock = dockOf(page);
    await dock.getByRole('button', { name: 'Assistente', exact: true }).click();

    const panel = page.getByRole('complementary', { name: 'Assistente' });
    await expect(panel).toBeVisible();
    await panel.getByPlaceholder('Chiedi a Hub').fill('come funziona il seguito?');
    await panel.getByRole('button', { name: 'Invia' }).click();

    await expect(panel.getByText('Posso già preparare le bozze per le risposte.')).toBeVisible();
    await expect(panel.getByText('SEGUITO:')).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Sì, preparamele', exact: true })).toBeVisible();

    await page.reload();
    await dockOf(page).getByRole('button', { name: 'Assistente', exact: true }).click();
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Sì, preparamele', exact: true })).toBeVisible();

    const shotsDir = process.env.HUB_E2E_SHOTS;
    if (shotsDir) {
      await page.screenshot({ path: `${shotsDir}/desk-seguito.png` });
    }

    await panel.getByRole('button', { name: 'Sì, preparamele', exact: true }).click();
    await expect(panel.getByText('Bozze pronte.')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Sì, preparamele', exact: true })).toHaveCount(0);
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
  }
});

test('A1/A2 (213): thinking trace folds to module names, opens steps & output, and keeps failure open in Assistente panel at 4K', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await pc.post('/trpc/assistant.newConversation', { headers: { 'content-type': 'application/json' } });

  try {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    const dock = dockOf(page);
    await dock.getByRole('button', { name: 'Assistente', exact: true }).click();

    const panel = page.getByRole('complementary', { name: 'Assistente' });
    await expect(panel).toBeVisible();

    await panel.getByPlaceholder('Chiedi a Hub').fill('controlla calendario e post-it');
    await panel.getByRole('button', { name: 'Invia' }).click();

    await expect(panel.getByRole('button', { name: 'In corso', exact: true })).toBeVisible();
    await expect(panel.getByText("In calendario non ci sono impegni e c'è un post-it aperto.")).toBeVisible();

    const traceToggle = panel.getByRole('button', { name: 'Calendario, Post-it', exact: true });
    await expect(traceToggle).toBeVisible();
    await expect(traceToggle).toHaveAttribute('aria-expanded', 'false');

    await traceToggle.click();
    await expect(traceToggle).toHaveAttribute('aria-expanded', 'true');
    const firstStepButton = panel.getByRole('button', { name: 'Calendario e turni', exact: true });
    await expect(firstStepButton).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Post-it aperti', exact: true })).toBeVisible();
    await firstStepButton.click();
    await expect(firstStepButton).toHaveAttribute('aria-expanded', 'true');

    const shotsDir = process.env.HUB_E2E_SHOTS;
    if (shotsDir) {
      await panel.screenshot({ path: `${shotsDir}/desk-strumenti-open.png` });
    }

    await panel.getByPlaceholder('Chiedi a Hub').fill('controlla calendario e audio rotto');
    await panel.getByRole('button', { name: 'Invia' }).click();

    const failedToggle = panel.getByRole('button', { name: 'Calendario, Audio non riuscito', exact: true });
    await expect(failedToggle).toBeVisible();
    await expect(failedToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(panel.getByRole('button', { name: 'Seleziona uscita audio' })).toBeVisible();

    if (shotsDir) {
      await panel.screenshot({ path: `${shotsDir}/desk-strumenti-fail.png` });
    }

    for (const machinePath of ['calendar.range', 'notes.open', 'audio.setOutput', 'assistant.ask']) {
      await expect(panel.getByText(machinePath)).toHaveCount(0);
    }
    const panelText = await panel.innerText();
    expect(panelText).not.toMatch(/\b\d+\s*ms\b/);
    expect(panelText).not.toMatch(/\b\d+\.\d+s\b/);
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
  }
});

test('decision 6: Assistente composer textarea does not clip its placeholder on desk at 4K', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');
    await dockOf(page).getByRole('button', { name: 'Assistente', exact: true }).click();
    const panel = page.getByRole('complementary', { name: 'Assistente' });
    await expect(panel).toBeVisible();
    const composer = panel.getByPlaceholder('Chiedi a Hub');
    await expect(composer).toBeVisible();
    const metrics = await composer.evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        lineHeight: Number.parseFloat(style.lineHeight),
        fontSize: Number.parseFloat(style.fontSize),
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight,
      };
    });
    expect(metrics.lineHeight).toBeGreaterThanOrEqual(metrics.fontSize);
    expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.clientHeight + 1);
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } }).catch(() => {});
  }
});

test('Plan 237 A3: thread badge and markWriterRead use server unreadByWriter when unread items are not loaded', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'clear' } });
  const base = Date.now() - 200_000;
  const runId = Date.now();
  const makeBatch = (items: Array<Record<string, unknown>>) =>
    pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'seed', items } });

  try {
    // 1 older unread lavoro item (will fall outside the 100-item loaded window).
    const r1 = await makeBatch([
      {
        writer: 'lavoro',
        title: 'Vecchia non letta',
        summary: 'Fuori finestra',
        dedupeKey: `e2e-237a3-old-${runId}`,
        createdAtMs: base,
      },
    ]);
    expect(r1.ok()).toBe(true);

    // 100 newer read backup items (two batches of 50 due to __fake/inbox cap).
    for (const offset of [0, 50]) {
      const batch = Array.from({ length: 50 }, (_, i) => ({
        writer: 'backup',
        title: `Backup ${offset + i}`,
        summary: `Controllo ${offset + i}`,
        dedupeKey: `e2e-237a3-b-${runId}-${offset + i}`,
        createdAtMs: base + (offset + i + 1) * 1000,
        readAtMs: base + (offset + i + 1) * 1000,
      }));
      const r = await makeBatch(batch);
      expect(r.ok()).toBe(true);
    }

    // 1 newest read lavoro item (so the thread row appears, with 0 loaded unread items).
    const r3 = await makeBatch([
      {
        writer: 'lavoro',
        title: 'Ultima letta',
        summary: 'Tutto letto in finestra.',
        dedupeKey: `e2e-237a3-new-${runId}`,
        createdAtMs: base + 101_000,
        readAtMs: base + 101_000,
      },
    ]);
    expect(r3.ok()).toBe(true);

    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk/assistant?tab=inbox');

    const lavoroRow = page.getByRole('button', { name: 'Lavoro, Tutto letto in finestra.' });
    await expect(lavoroRow).toBeVisible();
    await expect(lavoroRow.getByLabel('1 non letto')).toBeVisible();

    // Direct navigation to the thread verifies InboxThread triggers markWriterRead from unreadByWriter.
    await page.goto('/desk/assistant?tab=inbox&writer=lavoro');
    await expect(page.getByText('Tutto letto in finestra.')).toBeVisible();
    await expect
      .poll(async () => {
        const res = await pc.get('/trpc/inbox.state');
        const body: unknown = await res.json();
        return isRecord(body) && isRecord(body.result) && isRecord(body.result.data)
          ? body.result.data.unreadCount
          : -1;
      })
      .toBe(0);
  } finally {
    await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'clear' } }).catch(() => {});
  }
});
