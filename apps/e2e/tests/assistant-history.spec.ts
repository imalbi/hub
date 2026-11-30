import { expect, test } from './fixtures.ts';
import { answerQueries } from './desktop.ts';
import { SERVER_URL } from './hosts.ts';

const title = 'Richieste dell’assistente su questo PC';
const base = {
  source: 'text',
  startedAt: '2026-11-20T12:30:00.000Z',
  endedAt: '2026-11-20T12:30:01.000Z',
  question: null,
  reply: null,
  outcome: null,
  unknownTools: [],
  captureMs: null,
  transcriptionMs: null,
  planningMs: 120,
  executionMs: null,
};

test('history separates intent, clarification and outcomes with real timings and redaction notice at 4K', async ({
  page,
}) => {
  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await answerQueries(page, {
    'agents.list': [],
    'agents.localCalls': [],
    'agents.localCallsToday': 0,
    'assistant.history': [
      { ...base, id: 2, request: 'Trova qualcosa da ascoltare', status: 'no_action', actions: [] },
      {
        ...base,
        id: 1,
        source: 'voice',
        request: 'Abbassa il volume',
        status: 'success',
        question: 'Quale uscita?',
        reply: 'Cuffie',
        actions: [{ path: 'audio.setVolume', status: 'done' }],
        executionMs: 15,
        captureMs: 1000,
        transcriptionMs: 80,
      },
    ],
  });
  await page.goto('/desk/devices');
  await page.getByText(title, { exact: true }).click();
  const history = page.getByRole('region', { name: title });
  await expect(history.getByText(/dati sensibili riconosciuti sono oscurati/)).toBeVisible();
  await history.getByText('Trova qualcosa da ascoltare', { exact: true }).click();
  await expect(history.getByText('Nessuna azione selezionata')).toBeVisible();
  await history.getByText('Abbassa il volume', { exact: true }).click();
  await expect(history.getByText('Chiarimento: Quale uscita?')).toBeVisible();
  await expect(history.getByText('Risposta: Cuffie')).toBeVisible();
  await expect(history.getByText('audio.setVolume: Eseguita')).toBeVisible();
  await expect(history.getByText('15 ms', { exact: true })).toBeVisible();
  await expect(history.getByText('Non avviata', { exact: true })).toHaveCount(3);
  await expect(history).toHaveScreenshot('assistant-history.png');
});

test('deleting one request and all history requires a hold, leaving an empty state', async ({ page, pc }) => {
  await pc.post('/trpc/assistant.clearHistory', { data: { confirmed: true } });
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  // Use the direct fixture assistant boundary, never real audio.
  try {
    for (const text of ['prima richiesta', 'seconda richiesta']) {
      const response = await pc.post('/trpc/assistant.ask', { data: { text } });
      expect(response.ok()).toBe(true);
    }
    await page.goto('/desk/devices');
    await page.getByText(title, { exact: true }).click();
    const history = page.getByRole('region', { name: title });
    await history.getByText('seconda richiesta', { exact: true }).click();
    const remove = history.getByRole('button', { name: /Tieni premuto per eliminare la richiesta/ });
    await page.clock.install();
    await remove.click();
    await expect(history.getByText('seconda richiesta', { exact: true })).toBeVisible();
    await remove.focus();
    await page.keyboard.down('Space');
    await page.clock.runFor(900);
    await page.keyboard.up('Space');
    await expect(history.getByText('seconda richiesta', { exact: true })).toHaveCount(0);
    await expect(history.getByText('prima richiesta', { exact: true })).toBeVisible();
    const clear = history.getByRole('button', { name: 'Tieni premuto per eliminare tutto lo storico' });
    await clear.focus();
    await page.keyboard.down('Space');
    await page.clock.runFor(900);
    await page.keyboard.up('Space');
    await expect(history.getByText('Nessuna richiesta salvata.')).toBeVisible();
  } finally {
    await pc.post('/trpc/assistant.clearHistory', { data: { confirmed: true } });
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('history failure is visible and retry recovers without exposing server diagnostics', async ({ page }) => {
  let fail = true;
  await page.route('**/trpc/*assistant.history*', async (route) => {
    if (!fail) return route.fallback();
    await route.fulfill({
      status: 500,
      json: [{ error: { message: 'fixture', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } } }],
    });
  });
  await page.goto('/desk/devices');
  await page.getByText(title, { exact: true }).click();
  await expect(page.getByRole('alert').getByText('Impossibile leggere lo storico. Riprova.')).toBeVisible({
    timeout: 20000,
  });
  fail = false;
  await page.getByRole('button', { name: 'Riprova', exact: true }).click();
  await expect(page.getByText('Nessuna richiesta salvata.')).toBeVisible();
});
