import type { APIRequestContext, Page } from '@playwright/test';
import { answerQueries } from './desktop.ts';
import { expect, test } from './fixtures.ts';
import { SERVER_PORT, SERVER_URL } from './hosts.ts';

// Every test here saves the config: each gets its own server, so nothing has to be put back.
const RESTARTED = { timeout: 30_000 };

async function openNotes(pc: APIRequestContext) {
  const response = await pc.post(`http://localhost:${SERVER_PORT}/mcp`, {
    headers: { accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notes.open', arguments: {} } },
  });
  return JSON.stringify(await response.json());
}

async function saveClosed(page: Page, ...switches: string[]) {
  await page.goto('/desk/settings/privacy');
  for (const name of switches) await page.getByRole('switch', { name }).click();
  await page.getByRole('button', { name: 'Salva e riavvia' }).click();
  await expect(page.getByText('Impostazioni salvate, Hub è di nuovo attivo')).toBeVisible(RESTARTED);
}

test('C1: closing a module refuses the next agent request, and the page keeps the choice', async ({ page, pc }) => {
  const before = await openNotes(pc);
  expect(before).toContain('"result"');
  expect(before).not.toContain('closed to agents');
  await page.goto('/desk/settings');
  await page.getByRole('navigation', { name: 'Sezioni' }).getByRole('link', { name: 'Privacy' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Privacy', exact: true })).toBeVisible();
  const save = page.getByRole('button', { name: 'Salva e riavvia' });
  await expect(save).toBeDisabled();
  await saveClosed(page, 'Post-it: agenti collegati');
  await expect.poll(async () => openNotes(pc), RESTARTED).toContain('closed to agents');
  await page.reload();
  await expect(page.getByRole('switch', { name: 'Post-it: agenti collegati' })).not.toBeChecked();
  await expect(page.getByRole('switch', { name: 'Post-it: chat di Hub' })).toBeChecked();
  const row = page.getByRole('button', { name: /^Post-it/ });
  await expect(row).toContainText('Chiuso agli agenti');
  await row.click();
  await expect(page.getByText(/^Ultimo uso di un agente: oggi alle/)).toBeVisible();
  await expect(page.getByText(/^Ultimo tentativo rifiutato: oggi alle/)).toBeVisible();
  // The owner's own page still writes in it.
  expect((await pc.post('/trpc/notes.add', { data: { text: 'Prova' } })).ok()).toBe(true);
});

test('Annulla puts the switches back, and a save that fails says so and keeps the draft', async ({ page }) => {
  await page.goto('/desk/settings/privacy');
  const chat = page.getByRole('switch', { name: 'Calendario: chat di Hub' });
  await chat.click();
  await page.getByRole('button', { name: 'Annulla' }).click();
  await expect(chat).toBeChecked();
  await chat.click();
  await page.route('**/trpc/settings.savePrivacy*', (route) => route.abort());
  await page.getByRole('button', { name: 'Salva e riavvia' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Nessun modulo è cambiato' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Riprova' })).toBeEnabled();
  await expect(chat).not.toBeChecked();
});

test('unsaved choices wait on the page until Annulla', async ({ page }) => {
  await page.goto('/desk/settings/privacy');
  const sections = page.getByRole('navigation', { name: 'Sezioni' });
  const chat = page.getByRole('switch', { name: 'Calendario: chat di Hub' });
  const away = async () => {
    await sections.getByRole('link', { name: 'Aspetto' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Aspetto' })).toBeVisible();
    await sections.getByRole('link', { name: 'Privacy' }).click();
  };
  await chat.click();
  await away();
  await expect(chat).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Salva e riavvia' })).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath('draft-privacy.png') });
  await page.getByRole('button', { name: 'Annulla' }).click();
  await away();
  await expect(chat).toBeChecked();
  await expect(page.getByRole('button', { name: 'Salva e riavvia' })).toBeDisabled();
});

test('a refused tag list or table says so to its own control', async ({ page }) => {
  const [calendar, ...rest] = board.modules;
  const rows = { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } } }, title: 'Regole' };
  const withRows = {
    ...calendar,
    fields: [...(calendar?.fields ?? []), ['rules']],
    schema: { type: 'object', properties: { ...calendar?.schema?.properties, rules: rows } },
  };
  await answerQueries(page, { 'settings.privacy': { ...board, modules: [withRows, ...rest] } });
  const issues = [
    { module: 'calendar', path: ['mail', 'accounts'], message: 'Account sconosciuto' },
    { module: 'calendar', path: ['rules'], message: 'Serve una regola' },
  ];
  await page.route('**/trpc/settings.savePrivacy*', (route) =>
    route.fulfill({
      status: 422,
      json: [
        {
          error: {
            message: 'Invalid',
            code: -32022,
            data: { code: 'UNPROCESSABLE_CONTENT', httpStatus: 422, reason: null, issues },
          },
        },
      ],
    }),
  );
  await page.goto('/desk/settings/privacy');
  await page.getByRole('button', { name: /^Calendario/ }).click();
  await page.getByRole('button', { name: 'Aumenta Giorni da leggere' }).click();
  await page.getByRole('button', { name: 'Salva e riavvia' }).click();
  const tags = page.getByRole('combobox', { name: 'Account letti' });
  await expect(tags).toHaveAccessibleDescription(/Account sconosciuto/);
  await expect(tags).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByRole('group', { name: 'Regole' })).toHaveAccessibleDescription('Serve una regola');
});

test('modules with no declared data are together at the end, with the same switches', async ({ page }) => {
  await page.goto('/desk/settings/privacy');
  const others = page.getByRole('button', { name: /^Altri \d+ moduli, senza dati personali dichiarati/ });
  await expect(others).toContainText('Pomodoro');
  await expect(page.getByRole('switch', { name: 'Pomodoro: chat di Hub' })).toBeHidden();
  await others.click();
  await expect(page.getByRole('switch', { name: 'Pomodoro: chat di Hub' })).toBeVisible();
});

test('the chat says a closed module is closed and opens Privacy', async ({ page, pc }) => {
  await saveClosed(page, 'Post-it: chat di Hub');
  await expect
    .poll(
      async () =>
        (await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } }).catch(() => null))?.ok(),
      RESTARTED,
    )
    .toBe(true);
  await page.goto('/desk');
  await page.getByRole('button', { name: 'Assistente', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Assistente' });
  await panel.getByPlaceholder('Chiedi a Hub').fill('cosa dicono le note chiuse?');
  await panel.getByRole('button', { name: 'Invia' }).click();
  await expect(panel.getByText(/^Il modulo Post-it è chiuso alla chat/)).toBeVisible();
  await panel.screenshot({ path: test.info().outputPath('privacy-chat.png') });
  await panel.getByRole('link', { name: 'Apri Privacy' }).click();
  await expect(page).toHaveURL(/\/desk\/settings\/privacy$/);
});

const at = new Date('2026-11-04T09:42:00Z').getTime();
const open = { fields: [], schema: null, value: {}, used: null, refused: null };
const module = (name: string, holds: string | null) => ({ name, holds, ...open });
const board = {
  closedToAgents: ['notes'],
  closedToAssistant: ['audio'],
  modules: [
    {
      ...module('calendar', 'Impegni, turni, persone e luoghi'),
      fields: [
        ['mail', 'accounts'],
        ['mail', 'days'],
      ],
      schema: {
        type: 'object',
        properties: {
          mail: {
            type: 'object',
            properties: {
              accounts: {
                type: 'array',
                items: { type: 'string' },
                title: 'Account letti',
                description: 'La posta che il modulo controlla.',
              },
              days: {
                type: 'integer',
                title: 'Giorni da leggere',
                description: 'Quanto indietro cerca.',
                unit: 'giorni',
              },
              other: { type: 'string', title: 'Non di questa pagina' },
            },
          },
        },
      },
      value: { mail: { accounts: ['personale', 'candidature'], days: 14 } },
      used: { name: 'Claude Code', at },
    },
    module('notes', 'Note e promemoria'),
    module('audio', null),
    module('pomodoro', null),
  ],
  cloud: 'NVIDIA',
  agents: 2,
  mcp: true,
  backup: true,
};

test('the fields a module sends here are saved from here', async ({ page }) => {
  await answerQueries(page, { 'settings.privacy': board });
  let sent: unknown;
  await page.route('**/trpc/settings.savePrivacy*', (route) => {
    sent = route.request().postDataJSON();
    return route.abort();
  });
  await page.goto('/desk/settings/privacy');
  await page.getByRole('button', { name: /^Calendario/ }).click();
  await expect(page.getByText('Non di questa pagina')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Tutte le impostazioni di Calendario' })).toBeVisible();
  await page.getByRole('button', { name: 'Aumenta Giorni da leggere' }).click();
  await page.getByRole('button', { name: 'Salva e riavvia' }).click();
  await expect
    .poll(() => JSON.stringify(sent))
    .toContain(JSON.stringify([{ module: 'calendar', path: ['mail', 'days'], value: 15 }]));
});

for (const size of [
  { width: 3840, height: 2160, file: 'desk-settings-privacy-4k.png' },
  { width: 1440, height: 1100, file: 'desk-settings-privacy-1440.png' },
]) {
  test(`the page at ${size.width} matches the baseline`, async ({ page }) => {
    await page.setViewportSize(size);
    await page.clock.setFixedTime(new Date('2026-11-04T12:00:00Z'));
    await answerQueries(page, { 'settings.privacy': board });
    await page.goto('/desk/settings/privacy');
    await page.getByRole('button', { name: /^Calendario/ }).click();
    await expect(page.getByText('Ultimo uso di un agente: oggi alle')).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const surface = page.getByRole('main').locator('section.overflow-y-auto');
    await expect(surface).toHaveScreenshot(size.file, { animations: 'disabled' });
  });
}
