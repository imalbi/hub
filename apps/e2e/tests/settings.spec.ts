import { openPlayerBar } from './dock.ts';
import { expect, test } from './fixtures.ts';
import type { APIRequestContext, Page } from '@playwright/test';
import { SERVER_PORT, SERVER_URL } from './hosts.ts';
import { contrastRatio } from './contrast.ts';
import { deskRem } from './desk-scale.ts';

// Switching a module on or off restarts the fake server in place (`testing/fake.ts`): it is down for a moment and the
// socket reconnects with a back-off, so waiting for it is slower than any other assertion here.
const RESTARTED = { timeout: 30_000 };
const example = process.env.HUB_EXAMPLE_MODULES === '1';
const GENERAL_LINKS = ['Aspetto', 'Sistema e agenti', 'Privacy', 'Catalogo'];

// What the fake server's public modules read as, sorted by label; the example pass adds its own module.
const EXPECTED_MODULES = [
  'Abbinamento',
  'Accensione',
  'Audio',
  'Calendario',
  'Dispositivi',
  'Disposizione',
  'IA',
  'Media',
  'Pomodoro',
  'Post-it',
  'Ricerca web',
  'Sistema',
  'Stato',
  'Temi',
];

type ModuleState = { name: string; status: string };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** The `result.data` of a tRPC answer, checked as far as these specs read it. */
function data(body: unknown): unknown {
  if (!isRecord(body) || !isRecord(body.result)) throw new Error('not a tRPC result');
  return body.result.data;
}

async function moduleStates(pc: APIRequestContext) {
  const res = await pc.get('/trpc/settings.modules');
  const list = data(await res.json());
  if (!Array.isArray(list)) throw new Error('settings.modules is not a list');
  return list.flatMap((entry): ModuleState[] =>
    isRecord(entry) && typeof entry.name === 'string' && typeof entry.status === 'string'
      ? [{ name: entry.name, status: entry.status }]
      : [],
  );
}

/** Rewrites module status in settings responses. */
async function withModuleNotes(page: Page, change: (module: Record<string, unknown>) => void = () => {}) {
  // Batched with other queries: change only the
  // `settings.modules` result, found by its place in the batch.
  await page.route('**/trpc/*settings.modules*', async (route) => {
    const paths = decodeURIComponent(new URL(route.request().url()).pathname.split('/trpc/')[1] ?? '').split(',');
    const response = await route.fetch();
    const body: unknown = await response.json();
    if (Array.isArray(body))
      for (const [index, entry] of body.entries()) {
        if (paths[index] !== 'settings.modules') continue;
        for (const module of entry?.result?.data ?? []) {
          change(module);
        }
      }
    return route.fulfill({ response, json: body });
  });
}

/** Flip a module's switch on its page and save; resolves once Hub answered again, without a reload. */
async function saveSwitch(page: Page, name: string) {
  await page.goto(`/desk/settings/${name}`);
  const toggle = page.getByRole('switch', { name: 'Modulo attivo' });
  await expect(toggle).toBeVisible();
  // A marker that a reload would wipe: the page must come back by itself.
  await page.evaluate(() => Object.assign(window, { restartMarker: 1 }));
  await toggle.click();
  await page.getByRole('button', { name: 'Salva e riavvia' }).click();
  await expect(page.getByText('Riavvio in corso')).toBeVisible();
  await expect(page.getByText('Impostazioni salvate, Hub è di nuovo attivo')).toBeVisible(RESTARTED);
  expect(await page.evaluate(() => 'restartMarker' in window)).toBe(true);
}

/** Puts a module back on through the API and waits for the restart to finish, for a test that died halfway. */
async function ensureOn(pc: APIRequestContext, name: string) {
  const states = await moduleStates(pc);
  if (states.find((entry) => entry.name === name)?.status !== 'off') return;
  await pc.post('/trpc/settings.save', { data: { module: name, enabled: true } });
  await expect
    .poll(async () => (await moduleStates(pc).catch(() => [])).find((entry) => entry.name === name)?.status, RESTARTED)
    .toBe('on');
}

const section = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Sezioni' }).getByRole('link', { name: new RegExp(`^${name}\\b`) });
/** Leaves for Aspetto, waits for it, and comes back: the page in between is gone. */
async function leaveAndReturn(page: Page, name: string) {
  await section(page, 'Aspetto').click();
  await expect(page.getByRole('heading', { level: 2, name: 'Aspetto' })).toBeVisible();
  await section(page, name).click();
}

test.describe('unsaved edits', () => {
  test('they wait on their page until Annulla', async ({ page }) => {
    for (const [name, control, field] of [
      ['Pomodoro', 'Aumenta Durata del focus', 'Durata del focus'],
      ['Sistema e agenti', 'Aumenta Job simultanei', 'Job simultanei'],
    ] as const) {
      await page.goto('/desk/settings/appearance');
      await section(page, name).click();
      const value = page.getByRole('group', { name: field, exact: true }).getByRole('status');
      const stored = (await value.textContent()) ?? '';
      await page.getByRole('button', { name: control }).click();
      const edited = (await value.textContent()) ?? '';
      expect(edited).not.toBe(stored);
      await leaveAndReturn(page, name);
      await expect(value).toHaveText(edited);
      await expect(page.getByRole('button', { name: 'Salva e riavvia' })).toBeEnabled();
      await page.screenshot({ path: test.info().outputPath(`draft-${field}.png`) });
      await page.getByRole('button', { name: 'Annulla' }).click();
      await leaveAndReturn(page, name);
      await expect(value).toHaveText(stored);
      await expect(page.getByRole('button', { name: 'Salva e riavvia' })).toBeDisabled();
    }
  });

  test('IA keeps what was typed, never the key', async ({ page }) => {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk/settings/ia');
    const cloud = page.getByRole('region', { name: 'Modello cloud' });
    const local = page.getByRole('region', { name: 'Motore locale' });
    await cloud.getByRole('button', { name: 'Aggiungi profilo', exact: true }).click();
    const dialog = page.locator('dialog[open]');
    await dialog.getByRole('button', { name: 'NVIDIA', exact: true }).click();
    await dialog.getByRole('button', { name: 'Aggiungi profilo', exact: true }).click();
    await expect(dialog).toBeHidden();
    await cloud.getByLabel('Modello', { exact: true }).fill('modello-di-prova');
    await cloud.getByRole('button', { name: 'Imposta: Chiave', exact: true }).click();
    await cloud.locator('input[type="password"]').fill('chiave-inventata');
    await local.getByLabel('Modello', { exact: true }).fill('locale-di-prova');
    await leaveAndReturn(page, 'IA');
    await expect(cloud.getByLabel('Modello', { exact: true })).toHaveValue('modello-di-prova');
    await expect(local.getByLabel('Modello', { exact: true })).toHaveValue('locale-di-prova');
    await expect(cloud.getByText('Non impostata', { exact: true })).toBeVisible();
    await expect(cloud.locator('input[type="password"]')).toHaveCount(0);
    await expect(cloud.getByText('Modifiche non salvate', { exact: true })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('draft-ia.png') });
    await cloud.getByRole('button', { name: 'Annulla' }).click();
    await leaveAndReturn(page, 'IA');
    await expect(cloud.getByLabel('Modello', { exact: true })).toHaveValue('');
    await expect(local.getByLabel('Modello', { exact: true })).toHaveValue('locale-di-prova');
  });
});

test('a module without custom settings controls keeps the schema draft and cancel flow', async ({ page }) => {
  await page.goto('/desk/settings/pomodoro');
  const save = page.getByRole('button', { name: 'Salva e riavvia' });
  const focus = page.getByRole('group', { name: 'Durata del focus', exact: true }).getByRole('status');
  const stored = await focus.textContent();
  await expect(save).toBeDisabled();
  await page.getByRole('button', { name: 'Aumenta Durata del focus' }).click();
  await expect(save).toBeEnabled();
  await page.getByRole('button', { name: 'Annulla' }).click();
  await expect(focus).toHaveText(stored ?? '');
  await expect(save).toBeDisabled();
});

if (!example) {
  test('the calendar secretary section renders, saves and restores defaults at 4K', async ({ page, pc }) => {
    await page.setViewportSize({ width: 3840, height: 2160 });
    const defaults = { secretary: { enabled: true, leadMinutes: 30 } };
    try {
      await page.goto('/desk/settings/calendar');
      const section = page.getByRole('region', { name: 'Promemoria calendario' });
      const activeSwitch = section.getByRole('switch', { name: 'Attivo' });
      const leadGroup = section.getByRole('group', { name: 'Anticipo', exact: true });
      await expect(activeSwitch).toBeChecked();
      await expect(leadGroup.getByRole('status')).toHaveText('30 minuti');
      // The label is on the switch's own line, not above it out of line.
      const [track, words] = await Promise.all([
        activeSwitch.boundingBox(),
        section.getByText('Attivo', { exact: true }).boundingBox(),
      ]);
      if (!track || !words) throw new Error('the switch or its label is not on screen');
      expect(Math.abs(track.y + track.height / 2 - (words.y + words.height / 2))).toBeLessThan(1);
      await activeSwitch.uncheck();
      await section.getByRole('button', { name: 'Aumenta Anticipo' }).click();
      await expect(leadGroup.getByRole('status')).toHaveText('31 minuti');
      await page.getByRole('button', { name: 'Salva e riavvia' }).click();
      await expect(page.getByText('Impostazioni salvate, Hub è di nuovo attivo')).toBeVisible(RESTARTED);
      await page.reload();
      await expect(activeSwitch).not.toBeChecked();
      await expect(leadGroup.getByRole('status')).toHaveText('31 minuti');
      await section.getByRole('button', { name: 'Aumenta Anticipo' }).click();
      await expect(leadGroup.getByRole('status')).toHaveText('32 minuti');
    } finally {
      await pc.post('/trpc/settings.save', { data: { module: 'calendar', value: defaults } });
      await page.goto('/desk/settings/calendar');
      await expect(
        page.getByRole('region', { name: 'Promemoria calendario' }).getByRole('switch', { name: 'Attivo' }),
      ).toBeChecked(RESTARTED);
    }
  });

  test('core settings apply the MCP client and job limits after restart', async ({ page, pc, context }) => {
    const server = `http://localhost:${SERVER_PORT}`;
    const core = async () => await (await pc.get(`${server}/__fake/core`)).json();
    const original = await core();
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.goto('/desk/settings');
      await page.getByRole('link', { name: 'Sistema e agenti' }).click();
      const mcp = page.getByRole('region', { name: 'MCP' });
      await mcp.getByRole('switch', { name: 'Attivo' }).uncheck();
      await mcp.getByLabel('Client').click();
      await page.getByRole('option', { name: 'Codex' }).click();
      // Impostazioni > Privacy owns the closed modules (`privacy.spec.ts`).
      await expect(mcp.getByText('Moduli chiusi agli agenti')).toHaveCount(0);
      await page.getByRole('button', { name: 'Aumenta Job simultanei' }).click();
      await page.getByRole('button', { name: 'Salva e riavvia' }).click();
      await expect(page.getByText('Impostazioni salvate, Hub è di nuovo attivo')).toBeVisible(RESTARTED);
      await expect
        .poll(async () => core(), RESTARTED)
        .toEqual({ mcp: false, mcpClient: 'codex', jobs: original.jobs + 1 });
      await page.goto('/desk/devices');
      const command = page.getByText('codex mcp add hub --url http://127.0.0.1:4180/mcp', { exact: true });
      await expect(command).toBeVisible();
      await page.getByRole('button', { name: 'Copia comando' }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        'codex mcp add hub --url http://127.0.0.1:4180/mcp',
      );
      expect((await pc.get(`${server}/mcp`)).status()).toBe(404);
    } finally {
      await pc.post('/trpc/settings.saveCore', {
        data: {
          mcp: { enabled: original.mcp, client: original.mcpClient },
          jobs: { maxConcurrent: original.jobs },
        },
      });
      await expect.poll(async () => core().catch(() => null), RESTARTED).toEqual(original);
    }
  });

  test('the backup section shows its two fields in Italian and omits removed keep', async ({ page }) => {
    await page.goto('/desk/settings/core');
    const backup = page.getByRole('region', { name: 'Backup' });
    await expect(backup.getByRole('switch', { name: 'Attivo' })).toBeChecked();
    await expect(backup.getByText('Cartella', { exact: true })).toBeVisible();
    await expect(backup.getByRole('textbox', { name: 'Cartella' })).toBeVisible();
    await expect(backup.getByText('Copie da tenere')).toHaveCount(0);
    await expect(backup.getByRole('group', { name: 'Copie da tenere' })).toHaveCount(0);
  });

  test('the list has all general pages and a row per module with its state', async ({ page, pc }) => {
    await page.goto('/desk/settings');
    const list = page.getByRole('navigation', { name: 'Sezioni' });
    await expect(list.getByText('Generale', { exact: true })).toBeVisible();
    await expect(list.getByText('Moduli', { exact: true })).toBeVisible();
    await expect(list.getByRole('link', { name: /^Aspetto/ })).toBeVisible();
    for (const name of GENERAL_LINKS)
      await expect(list.getByRole('link', { name: new RegExp(`^${name}`) })).toBeVisible();
    // General pages and every module the server knows must each occupy one row.
    const states = await moduleStates(pc);
    expect(states.length).toBeGreaterThan(5);
    await expect(list.getByRole('link')).toHaveCount(states.length + GENERAL_LINKS.length);
    await expect(list.getByRole('link', { name: /^Pomodoro\s*Attivo/ })).toBeVisible();
    // Every public module has Italian copy: Musica once listed as the raw name "Music".
    await expect(list.getByRole('link', { name: /^Audio\s*Attivo/ })).toBeVisible();
    await expect(list.getByRole('link', { name: /^Music\b/ })).toHaveCount(0);
  });

  test('modules read in Italian alphabetical order, and Impostazioni opens on Aspetto', async ({ page }) => {
    // Only the names are read here: a missing setup writes its note in the same row.
    await withModuleNotes(page, (module) => {
      delete module.note;
    });
    await page.goto('/desk/settings');
    await expect(page).toHaveURL(/\/desk\/settings\/appearance$/);
    const list = page.getByRole('navigation', { name: 'Sezioni' });
    await expect(list.getByRole('link', { name: /^Aspetto/ })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { level: 2, name: 'Aspetto' })).toBeVisible();
    // After the general rows: by label, so a module sits where its Italian name falls, not its id. Read once the
    // list has loaded (it read an empty list under the parallel verify).
    await expect(list.getByRole('link')).toHaveCount(EXPECTED_MODULES.length + GENERAL_LINKS.length);
    const rows = (await list.getByRole('link').allTextContents()).map((text) => text.replace(/\s*Attivo$/, '').trim());
    expect(rows.slice(0, GENERAL_LINKS.length)).toEqual([
      expect.stringMatching(/^Aspetto/),
      'Sistema e agenti',
      'Privacy',
      'Catalogo',
    ]);
    expect(rows.slice(GENERAL_LINKS.length)).toEqual(EXPECTED_MODULES);
    await page.goBack();
    await expect(page).not.toHaveURL(/settings/);
  });

  test('a row has a dot only when it is off or has a setup note', async ({ page }) => {
    await withModuleNotes(page, (module) => {
      if (module.name === 'audio') module.status = 'off';
      if (module.name === 'calendar') module.note = 'Configurazione richiesta';
    });
    await page.goto('/desk/settings/appearance');
    const row = (name: RegExp) => page.getByRole('navigation', { name: 'Sezioni' }).getByRole('link', { name });
    await expect(row(/^Calendario/)).toContainText('Configurazione richiesta');
    await expect(row(/^Calendario/).locator('[data-state-dot]')).toHaveCount(1);
    await expect(row(/^Audio/)).toContainText('Spento');
    await expect(row(/^Audio/).locator('[data-state-dot]')).toHaveCount(1);
    await expect(row(/^Pomodoro/).locator('[data-state-dot]')).toHaveCount(0);
    await expect(row(/^Pomodoro/)).toHaveText(/^Pomodoro\s*Attivo$/);
  });

  test('a module row opens its page beside the list; no redundant back row; browser back and a deep link work', async ({
    page,
  }) => {
    await page.goto('/desk/settings');
    await page
      .getByRole('navigation', { name: 'Sezioni' })
      .getByRole('link', { name: /^Pomodoro/ })
      .click();
    await expect(page).toHaveURL(/\/desk\/settings\/pomodoro$/);
    await expect(page.getByRole('heading', { level: 2, name: 'Pomodoro' })).toBeVisible();
    // The list is still there: it stays on the left while the page opens next to it.
    await expect(page.getByRole('navigation', { name: 'Sezioni' })).toBeVisible();
    await expect(page.getByRole('main').getByRole('link', { name: 'Impostazioni', exact: true })).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(/\/desk\/settings\/appearance$/);
    // A deep link loads the page by itself, and Aspetto opens the same way.
    await page.goto('/desk/settings/audio');
    await expect(page.getByRole('heading', { level: 2, name: 'Audio' })).toBeVisible();
    await page.goto('/desk/settings/appearance');
    await expect(page.getByRole('region', { name: 'Aspetto' })).toBeVisible();
    // The rail still marks Impostazioni on a nested page.
    await expect(
      page.getByRole('navigation', { name: 'Zone' }).getByRole('link', { name: 'Impostazioni' }),
    ).toHaveAttribute('aria-current', 'page');
  });

  test('a flat field is a control and a list of objects is rows; a refused value shows its message and saves nothing', async ({
    page,
    pc,
  }) => {
    await page.goto('/desk/settings/pomodoro');
    const save = page.getByRole('button', { name: 'Salva e riavvia' });
    await expect(save).toBeDisabled();
    await page.getByRole('button', { name: 'Aumenta Durata del focus' }).click();
    await expect(save).toBeEnabled();
    await page.getByRole('button', { name: 'Annulla' }).click();
    await expect(save).toBeDisabled();

    // Audio's outputs are rows of objects: empty required cells are refused once under each field in Italian.
    await page.goto('/desk/settings/audio');
    await page.getByRole('button', { name: 'Aggiungi: Uscite audio' }).click();
    const labelCell = page.getByRole('textbox', { name: 'Nome riga 1' });
    const matchCell = page.getByRole('textbox', { name: 'Testo da cercare riga 1' });
    await expect(labelCell).toBeVisible();
    await expect(matchCell).toBeVisible();
    await expect(save).toBeEnabled();
    await save.click();
    await expect(labelCell).toHaveAccessibleDescription('Obbligatorio');
    await expect(matchCell).toHaveAccessibleDescription('Obbligatorio');
    await expect(page.getByText('Obbligatorio', { exact: true })).toHaveCount(2);
    await expect(
      page.getByText(/Invalid input|expected string|Too small|Too big|Invalid option|Invalid URL/),
    ).toHaveCount(0);
    await expect(page.getByText('Riavvio in corso')).toHaveCount(0);
    // Typed value stays while only the remaining empty cell shows the error.
    await labelCell.fill('Casse prova');
    await save.click();
    await expect(labelCell).toHaveValue('Casse prova');
    await expect(labelCell).not.toHaveAccessibleDescription('Obbligatorio');
    await expect(matchCell).toHaveAccessibleDescription('Obbligatorio');
    await expect(page.getByText('Obbligatorio', { exact: true })).toHaveCount(1);
    const input = encodeURIComponent(JSON.stringify({ module: 'audio' }));
    const config = data(await (await pc.get(`/trpc/settings.config?input=${input}`)).json());
    expect(isRecord(config) && config.value).toBeFalsy();
  });

  test('a save restarts Hub: Riavvio in corso shows, then the page is back by itself and the module is off', async ({
    page,
    pc,
  }) => {
    try {
      await saveSwitch(page, 'pomodoro');
      await expect(
        page.getByRole('navigation', { name: 'Sezioni' }).getByRole('link', { name: /^Pomodoro\s*Spento/ }),
      ).toBeVisible(RESTARTED);
      expect((await moduleStates(pc)).find((entry) => entry.name === 'pomodoro')?.status).toBe('off');
      // Off hides the module from the phone's list too: names only, and not this one.
      const enabled = data(await (await pc.get('/trpc/modules.enabled')).json());
      expect(Array.isArray(enabled) && enabled.includes('pomodoro')).toBe(false);
    } finally {
      await ensureOn(pc, 'pomodoro');
    }
  });
}

if (!example) {
  test('Media without a catalog module keeps the player and audio control', async ({ page }) => {
    await page.goto('/desk/media');
    await expect(page.locator('main').getByRole('region', { name: 'Media', exact: true })).toBeVisible();
    await openPlayerBar(page);
    await expect(page.getByRole('button', { name: 'Audio: Cuffie', exact: true })).toBeVisible();
    await expect(page.getByRole('searchbox', { name: 'Cerca musica' })).toHaveCount(0);
  });
}

/** The saved slice of a module's config as the server holds it now. */
async function savedValue(pc: APIRequestContext, name: string) {
  const input = encodeURIComponent(JSON.stringify({ module: name }));
  const config = data(await (await pc.get(`/trpc/settings.config?input=${input}`)).json());
  if (!isRecord(config)) throw new Error('no config');
  return config.value;
}

/** Saves the draft and waits for Hub to be back, like a real owner would. */
async function saveDraft(page: Page) {
  await page.getByRole('button', { name: 'Salva e riavvia' }).click();
  await expect(page.getByText('Impostazioni salvate, Hub è di nuovo attivo')).toBeVisible(RESTARTED);
}

/** Back to nothing written, for the next test (a plain API save restarts the fake in place). */
async function clearExample(pc: APIRequestContext) {
  if ((await savedValue(pc, 'hello')) === undefined) return;
  await pc.post('/trpc/settings.save', { data: { module: 'hello', enabled: true, value: {} } });
  await expect
    .poll(async () => JSON.stringify(await savedValue(pc, 'hello').catch(() => 'down')), RESTARTED)
    .toBe('{}');
}

if (example) {
  test(
    'a field shows its Italian title as name and its help as description, with the fallback when unset',
    { tag: '@example' },
    async ({ page }) => {
      await page.goto('/desk/settings/hello');
      await expect(
        page.getByText('Se lo spegni perdi: un saluto di esempio, utile per scrivere un modulo nuovo.', {
          exact: true,
        }),
      ).toBeVisible();
      const greeting = page.getByRole('textbox', { name: 'Saluto', exact: true });
      await expect(greeting).toHaveAccessibleDescription(/La frase che il modulo mostra\./);
      const interval = page.getByRole('group', { name: 'Intervallo', exact: true });
      await expect(interval).toHaveAccessibleDescription(/Ogni quanto ripete il saluto\./);
      // Unset with a default: the fallback is named, through the option label for a choice.
      await expect(interval).toHaveAccessibleDescription(/Predefinito: 15 minuti/);
      await expect(page.getByRole('button', { name: /^Luogo:/ })).toHaveAccessibleDescription(/Predefinito: In sede/);
      // Optional with no default.
      await expect(page.getByRole('textbox', { name: 'Soprannome', exact: true })).toHaveAccessibleDescription(
        /Non impostato/,
      );
    },
  );

  test('the first step on an unset number starts from the default on screen', { tag: '@example' }, async ({ page }) => {
    await page.goto('/desk/settings/hello');
    const interval = page.getByRole('group', { name: 'Intervallo', exact: true });
    await interval.getByRole('button', { name: 'Aumenta Intervallo' }).click();
    await expect(interval.getByRole('status')).toHaveText(/^16 /);
  });

  test(
    'picking a labelled number saves the number and nothing unset is written',
    { tag: '@example' },
    async ({ page, pc }) => {
      try {
        await page.goto('/desk/settings/hello');
        await page.getByRole('button', { name: /^Luogo:/ }).click();
        await page.getByRole('option', { name: 'Ibrido' }).click();
        await saveDraft(page);
        // Only what the owner set: no `repeatMinutes`, no `nickname`, no other default.
        expect(await savedValue(pc, 'hello')).toEqual({ place: 3 });
      } finally {
        await clearExample(pc);
      }
    },
  );

  test(
    'a map of numbers is rows: add, change and remove save exactly that map; a bad key holds Salva',
    { tag: '@example' },
    async ({ page, pc }) => {
      // Two saves, each restarting Hub.
      test.setTimeout(90_000);
      try {
        await page.goto('/desk/settings/hello');
        const save = page.getByRole('button', { name: 'Salva e riavvia' });
        const add = page.getByRole('button', { name: 'Aggiungi: Pesi' });
        await add.click();
        // A new row has no key yet: refused before anything is saved.
        await expect(page.getByRole('alert').filter({ hasText: 'La chiave non può essere vuota.' })).toBeVisible();
        await page.getByRole('textbox', { name: 'Pesi: chiave, riga 1' }).fill('alfa');
        await page.getByRole('button', { name: 'Aumenta alfa' }).click();
        await page.getByRole('button', { name: 'Aumenta alfa' }).click();
        await add.click();
        await page.getByRole('textbox', { name: 'Pesi: chiave, riga 2' }).fill('alfa');
        await expect(page.getByRole('alert').filter({ hasText: "c'è già" })).toBeVisible();
        await expect(save).toBeDisabled();
        await page.getByRole('textbox', { name: 'Pesi: chiave, riga 2' }).fill('beta');
        await expect(save).toBeEnabled();
        await saveDraft(page);
        expect(await savedValue(pc, 'hello')).toEqual({ weights: { alfa: 0.2, beta: 0 } });

        await page.reload();
        await page.getByRole('button', { name: 'Aumenta alfa' }).click();
        await page.getByRole('button', { name: 'Rimuovi beta' }).click();
        await saveDraft(page);
        expect(await savedValue(pc, 'hello')).toEqual({ weights: { alfa: 0.3 } });
      } finally {
        await clearExample(pc);
      }
    },
  );

  for (const size of [
    { width: 1920, height: 1080 },
    { width: 3840, height: 2160 },
  ]) {
    test(`Avanzate fits its panel at ${size.width}x${size.height}`, { tag: '@example' }, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto('/desk/settings/hello');
      const panel = page.getByRole('region', { name: 'Avanzate' });
      const disclosure = panel.getByRole('button', { name: /^Gruppi/ });
      await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
      await disclosure.click();
      await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
      await panel.getByRole('textbox', { name: 'Valore di Gruppi' }).fill(`[{"name":"${'x'.repeat(300)}","tags":[]}]`);
      const overflow = await panel.evaluate((root) => {
        const edge = root.getBoundingClientRect().right;
        const wider = [...root.querySelectorAll('*')].filter((el) => el.getBoundingClientRect().right > edge + 0.5);
        return { scrolls: root.scrollWidth > root.clientWidth, wider: wider.map((el) => el.tagName) };
      });
      expect(overflow).toEqual({ scrolls: false, wider: [] });
    });
  }

  test('a long module page scrolls only inside the desk, never the document', { tag: '@example' }, async ({ page }) => {
    // Screen-reader-only live regions are absolutely positioned: without a containing block inside the
    // scroller they were placed against the body and stretched the document, so the page had two scrollbars.
    await page.setViewportSize({ width: 1280, height: 500 });
    await page.goto('/desk/settings/hello');
    await expect(page.getByRole('heading', { name: 'Essenziale' })).toBeVisible();
    const sizes = await page.evaluate(() => ({
      document: document.documentElement.scrollHeight,
      viewport: window.innerHeight,
    }));
    expect(sizes.document).toBeLessThanOrEqual(sizes.viewport);
  });

  test('broken JSON in an advanced block holds Salva until it parses again', { tag: '@example' }, async ({ page }) => {
    await page.goto('/desk/settings/hello');
    const save = page.getByRole('button', { name: 'Salva e riavvia' });
    // The switch makes the draft dirty on its own, so only the broken JSON can be what holds Salva back.
    await page.getByRole('switch', { name: 'Modulo attivo' }).click();
    await expect(save).toBeEnabled();
    const block = page.getByRole('region', { name: 'Avanzate' });
    await block.getByRole('button', { name: /^Gruppi/ }).click();
    const text = block.getByRole('textbox', { name: 'Valore di Gruppi' });
    await expect(text).toHaveCSS('font-family', /mono/i);
    await text.fill('{');
    await expect(page.getByText(/JSON non valido/)).toBeVisible();
    await expect(save).toBeDisabled();
    await text.fill('[]');
    await expect(page.getByText('JSON valido')).toBeVisible();
    await expect(save).toBeEnabled();
  });

  for (const width of [1440, 1920, 3840]) {
    test(
      `word-map chips share control typography and row height at ${width}`,
      { tag: '@example' },
      async ({ page }) => {
        await page.setViewportSize({ width, height: width === 3840 ? 2160 : width === 1920 ? 1080 : 900 });
        await page.goto('/desk/settings/hello');
        await page.getByRole('button', { name: 'Aggiungi: Categorie' }).click();
        const key = page.getByRole('textbox', { name: 'Categorie: chiave, riga 1' });
        await key.fill('alfa');
        const tags = page.getByRole('combobox', { name: 'Categorie: valore, riga 1' });
        const keyHeight = await key.locator('xpath=..').evaluate((el) => el.getBoundingClientRect().height);
        const emptyHeight = await tags.evaluate((el) => el.closest('.cursor-text')?.getBoundingClientRect().height);
        expect.soft(emptyHeight).toBeCloseTo(keyHeight, 0);
        await tags.fill('primo');
        await tags.press('Enter');
        const chip = page.getByRole('listitem', { name: 'primo', exact: true });
        await expect(chip).toBeVisible();
        const font = await page
          .getByRole('textbox', { name: 'Saluto', exact: true })
          .evaluate((el) => getComputedStyle(el).fontSize);
        await expect.soft(chip).toHaveCSS('font-size', font);
        await expect.soft(tags).toHaveCSS('font-size', font);
        const heights = await tags.evaluate((el) => {
          const box = el.closest('.cursor-text');
          if (!box) throw new Error('Missing tag box');
          return box.getBoundingClientRect().height;
        });
        expect.soft(heights).toBeGreaterThanOrEqual(keyHeight);
        if (width === 3840) expect(heights).toBeCloseTo(keyHeight, 0);
        expect(await contrastRatio(chip)).toBeGreaterThanOrEqual(4.5);
        await tags.press('Tab');
        await page.keyboard.press('Shift+Tab');
        await expect(tags).toBeFocused();
        await expect(page.getByText('1 aggiunto', { exact: true })).toBeVisible();
        await tags.press('Backspace');
        await page.keyboard.press('Delete');
        await expect(chip).toHaveCount(0);
      },
    );
  }

  test(
    'a stepper, a select, a multi-select and a text input share height and text size',
    { tag: '@example' },
    async ({ page }) => {
      await page.goto('/desk/settings/hello');
      const controls = [
        page.getByRole('group', { name: 'Intervallo', exact: true }),
        page.getByRole('button', { name: /^Luogo:/ }),
        page.getByRole('button', { name: /^Luoghi accettati:/ }),
        page.getByRole('textbox', { name: 'Saluto', exact: true }).locator('xpath=..'),
      ];
      const measured = [];
      for (const control of controls) {
        await expect(control).toBeVisible();
        const box = await control.boundingBox();
        const size = await control.evaluate((el) => getComputedStyle(el).fontSize);
        measured.push({ height: Math.round(box?.height ?? 0), size });
      }
      expect(new Set(measured.map((entry) => entry.height)).size, JSON.stringify(measured)).toBe(1);
      expect(new Set(measured.map((entry) => entry.size)).size, JSON.stringify(measured)).toBe(1);
    },
  );
}

if (example) {
  for (const [device, oldList] of [
    ['with nothing kept', false],
    ['that still keeps the old list of modules', true],
  ] as const)
    test(
      `post-it keeps its snapshot without a link when its module is off, on a device ${device}`,
      { tag: '@example' },
      async ({ page, pc }) => {
        test.setTimeout(90_000);
        const added = await pc.post('/trpc/notes.add', {
          data: {
            text: 'Saluto conservato',
            about: { source: 'hello-greetings', id: '1', title: 'Ciao dal modulo di esempio' },
          },
        });
        const note = (await added.json()).result.data;
        const addedSecond = await pc.post('/trpc/notes.add', {
          data: { text: 'Secondo saluto', about: { source: 'hello-greetings', id: '2', title: 'Ciao a tutti' } },
        });
        const secondNote = (await addedSecond.json()).result.data;
        let releaseEnabled = () => {};
        const enabledGate = new Promise<void>((resolve) => {
          releaseEnabled = resolve;
        });
        try {
          await pc.post('/trpc/layout.save', {
            data: { zone: 'overview', items: [{ widget: 'notes', size: 'wide', x: 0, y: 0 }] },
          });
          await saveSwitch(page, 'hello');
          await page.goto('/icon.svg');
          await page.evaluate(() => void indexedDB.deleteDatabase('hub-kept'));
          if (oldList) {
            // The list as it was before the switch, from a visit the server answered with it.
            const old = [...(await (await pc.get('/trpc/modules.enabled')).json()).result.data, 'hello'];
            await page.route('**/trpc/modules.enabled*', (route) => route.fulfill({ json: { result: { data: old } } }));
            await page.goto('/desk');
            await expect(page.getByRole('link', { name: 'Esempio' }).first()).toBeVisible();
            await page.waitForTimeout(1500);
            await page.goto('/icon.svg');
            await page.unroute('**/trpc/modules.enabled*');
          }
          const failed = 'Alcuni dati non si sono caricati';
          await page.addInitScript((text) => {
            new MutationObserver(() => {
              if (document.body?.innerText.includes(text)) Object.assign(window, { sawFailure: true });
            }).observe(document, { childList: true, subtree: true });
          }, failed);
          await page.route('**/trpc/*modules.enabled*', async (route) => {
            await enabledGate;
            await route.continue();
          });
          const errors: string[] = [];
          const failedResponses: string[] = [];
          const lookups: string[] = [];
          page.on('request', (request) => {
            if (request.url().includes('hello.getRecord')) lookups.push(request.url());
          });
          page.on('response', (response) => {
            if (response.status() === 404) failedResponses.push(response.url());
          });
          page.on('pageerror', (error) => errors.push(error.message));
          page.on('console', (message) => {
            if (message.type() === 'error') errors.push(message.text());
          });
          await page.goto('/desk', { waitUntil: 'domcontentloaded' });
          const card = page
            .getByRole('region', { name: 'Post-it', exact: true })
            .locator('li')
            .filter({ hasText: 'Saluto conservato' });
          await expect(card.getByText('Ciao dal modulo di esempio')).toBeVisible();
          if (!oldList) await expect(card.getByRole('link')).toHaveCount(0);
          const enabledResponse = page.waitForResponse((response) => response.url().includes('modules.enabled'));
          releaseEnabled();
          await enabledResponse;
          if (oldList) {
            // The old list asks a module that is gone; what the owner sees is the snapshot, and no failure.
            expect(lookups.length).toBeGreaterThan(0);
            await expect.poll(() => failedResponses.length).toBeGreaterThan(0);
            await page.waitForTimeout(1000);
          } else {
            expect(lookups).toEqual([]);
            expect(errors, `404 responses: ${failedResponses.join(', ')}`).toEqual([]);
          }
          await expect(card.getByText('Ciao dal modulo di esempio')).toBeVisible();
          await expect(card.getByRole('link')).toHaveCount(0);
          expect(await page.evaluate(() => 'sawFailure' in window)).toBe(false);
        } finally {
          releaseEnabled();
          await ensureOn(pc, 'hello');
          await pc.post('/trpc/notes.remove', { data: { id: note.id } });
          await pc.post('/trpc/notes.remove', { data: { id: secondNote.id } });
          await pc.post('/trpc/layout.reset', { data: { zone: 'overview' } });
        }
      },
    );
  test(
    'switching the example module off hides it everywhere after the restart, and on brings it and its data back',
    { tag: '@example' },
    async ({ page, pc }) => {
      const rail = page.getByRole('navigation', { name: 'Zone' });
      const count = async () => {
        const state = data(await (await pc.get('/trpc/hello.state')).json());
        if (!isRecord(state) || typeof state.count !== 'number') throw new Error('no count');
        return state.count;
      };
      await pc.post('/trpc/hello.greet', { data: {} });
      const before = await count();
      expect(before).toBeGreaterThan(0);
      try {
        await page.goto('/desk');
        await expect(rail.getByRole('link', { name: 'Esempio', exact: true })).toBeVisible();
        await expect(rail.getByRole('link', { name: 'Lavoro', exact: true })).toBeVisible();

        await saveSwitch(page, 'hello');
        await expect(rail.getByRole('link', { name: 'Esempio', exact: true })).toHaveCount(0, RESTARTED);
        // Its section was the only one on Lavoro, so the zone goes with it.
        await expect(rail.getByRole('link', { name: 'Lavoro', exact: true })).toHaveCount(0);
        await page.goto('/desk');
        await page.getByRole('button', { name: 'Modifica', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Aggiungi Esempio', exact: true })).toHaveCount(0);
        await page.goto('/desk/hello');
        await expect(page.getByText('Pagina non trovata')).toBeVisible();

        await saveSwitch(page, 'hello');
        await expect(rail.getByRole('link', { name: 'Esempio', exact: true })).toBeVisible(RESTARTED);
        await expect(rail.getByRole('link', { name: 'Lavoro', exact: true })).toBeVisible();
        // Its database file was not touched while it was off.
        expect(await count()).toBe(before);
      } finally {
        await ensureOn(pc, 'hello');
      }
    },
  );
}

test('settings details keep the section rail without a redundant back link', async ({ page }) => {
  for (const route of ['appearance', 'core', 'privacy', 'catalog', 'pomodoro']) {
    await page.goto(`/desk/settings/${route}`);
    await expect(page.getByRole('navigation', { name: 'Sezioni' })).toBeVisible();
    await expect(page.getByRole('main').getByRole('link', { name: 'Impostazioni', exact: true })).toHaveCount(0);
  }
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
]) {
  test(
    `settings sections fit horizontally at ${viewport.width}x${viewport.height}`,
    { tag: '@example' },
    async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.goto('/desk/settings/appearance');
      const navigation = page.getByRole('navigation', { name: 'Sezioni' });
      await expect(navigation.getByRole('link', { name: 'Temi Attivo', exact: true })).toBeVisible();
      const routes = await navigation
        .getByRole('link')
        .evaluateAll((links) => links.map((link) => link.getAttribute('href')));
      const section = page.locator('main section.overflow-y-auto');
      for (const route of routes) {
        if (!route) throw new Error('Settings link has no route');
        await page.goto(route);
        if (route.endsWith('/appearance')) {
          await expect(page.getByRole('radio', { name: 'Scuro', exact: true })).toBeChecked();
        } else if (route.endsWith('/core')) {
          await expect(page.getByText('Job simultanei', { exact: true })).toBeVisible();
        } else if (route.endsWith('/privacy')) {
          await expect(page.getByRole('switch', { name: 'Calendario: chat di Hub' })).toBeVisible();
        } else if (route.endsWith('/catalog')) {
          await expect(page.getByRole('textbox')).toBeVisible();
        } else {
          await expect(page.getByRole('switch', { name: 'Modulo attivo' })).toBeVisible();
        }
        await page.evaluate(() => document.fonts.ready);
        const geometry = await section.evaluate((element) => ({
          client: element.clientWidth,
          scroll: element.scrollWidth,
          gutter: getComputedStyle(element).scrollbarGutter,
        }));
        expect.soft(geometry.scroll, `${route}: ${JSON.stringify(geometry)}`).toBeLessThanOrEqual(geometry.client);
        expect(geometry.gutter).toBe('stable');
        if (route.endsWith('/appearance')) {
          const activeRow = page.locator('label', { has: page.getByRole('radio', { name: 'Scuro', exact: true }) });
          await expect(activeRow).toBeVisible();
          for (const text of ['Scuro', 'neutro']) {
            expect(await contrastRatio(activeRow.getByText(text, { exact: true }))).toBeGreaterThanOrEqual(4.5);
          }
          const swatches = activeRow.locator('[data-theme]');
          await expect(swatches.locator('span')).toHaveCount(5);
          const bounds = await section.boundingBox();
          if (!bounds) throw new Error('Settings section has no bounds');
          for (const element of [activeRow, swatches]) {
            const box = await element.boundingBox();
            if (!box) throw new Error('Theme row has no bounds');
            expect.soft(box.x).toBeGreaterThanOrEqual(bounds.x);
            expect.soft(box.x + box.width).toBeLessThanOrEqual(bounds.x + geometry.client);
          }
        }
      }
    },
  );
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
]) {
  test(`settings section track leaves the dock clearance at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/desk/settings/appearance');
    await expect(page.getByRole('radio', { name: 'Scuro', exact: true })).toBeVisible();
    const geometry = await page.locator('[data-page-surface]').evaluate((frame) => {
      const section = frame.querySelector('section');
      if (!section) throw new Error('Missing Settings section');
      const outer = frame.getBoundingClientRect();
      const inner = section.getBoundingClientRect();
      const style = getComputedStyle(frame);
      const content = getComputedStyle(section);
      return {
        top: inner.top - outer.top - frame.clientTop,
        bottom: outer.bottom - inner.bottom - frame.clientTop,
        right: outer.right - inner.right - frame.clientLeft,
        clip: style.clipPath,
        radius: style.borderTopRightRadius,
        framePaddingBottom: parseFloat(style.paddingBottom),
        sectionPaddingTop: parseFloat(content.paddingTop),
        paddingTop: section.firstElementChild ? parseFloat(getComputedStyle(section.firstElementChild).paddingTop) : 0,
        paddingBottom: parseFloat(content.paddingBottom),
        paddingRight: parseFloat(content.paddingRight),
      };
    });
    for (const [edge, gap] of Object.entries({ top: geometry.top, right: geometry.right }))
      expect.soft(Math.abs(gap), `${edge}: ${JSON.stringify(geometry)}`).toBeLessThanOrEqual(1);
    expect.soft(Math.abs(geometry.bottom - geometry.framePaddingBottom)).toBeLessThanOrEqual(1);
    expect.soft(geometry.framePaddingBottom).toBeGreaterThan(0);
    expect.soft(geometry.clip).toBe('none');
    const rem = deskRem(viewport.width);
    expect.soft(geometry.sectionPaddingTop).toBe(0);
    expect.soft(geometry.paddingTop).toBe(1.5 * rem);
    expect.soft(geometry.paddingBottom).toBe(1.5 * rem);
    expect.soft(geometry.paddingRight).toBeGreaterThanOrEqual(0.5 * rem);
  });

  test(`settings long draft and navigation scroll independently at ${viewport.width}x${viewport.height}`, async ({
    page,
    pc,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.goto('/desk/settings/audio');
    const section = page.locator('main section.overflow-y-auto');
    const nav = page.getByRole('navigation', { name: 'Sezioni' });
    const add = page.getByRole('button', { name: 'Aggiungi: Uscite audio' });
    for (let row = 0; row < 32; row++) await add.click();
    const last = page.getByRole('textbox', { name: 'Testo da cercare riga 32', exact: true });
    await last.fill('Fixture output');
    await expect(page.getByRole('button', { name: 'Salva e riavvia' })).toBeEnabled();
    await nav.evaluate((element) => {
      const link = element.querySelector('a');
      if (!link) throw new Error('Missing navigation fixture anchor');
      for (let index = 0; index < 60; index++) element.append(link.cloneNode(true));
    });
    await section.evaluate((element) => {
      element.scrollTop = 0;
    });
    await nav.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    expect(await nav.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    expect(await section.evaluate((element) => element.scrollTop)).toBe(0);
    const navTop = await nav.evaluate((element) => element.scrollTop);
    await section.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    expect(await section.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    expect(await nav.evaluate((element) => element.scrollTop)).toBe(navTop);
    const cancel = page.getByRole('button', { name: 'Annulla', exact: true });
    const save = page.getByRole('button', { name: 'Salva e riavvia', exact: true });
    for (const control of [last, add, cancel, save]) await expect(control).toBeInViewport({ ratio: 1 });
    const bottom = await section.evaluate((element) => element.getBoundingClientRect().bottom);
    const finalBox = await add.boundingBox();
    const fieldBox = await last.boundingBox();
    const actionBox = await cancel.boundingBox();
    if (!finalBox || !fieldBox || !actionBox) throw new Error('Missing form geometry');
    expect(bottom - finalBox.y - finalBox.height).toBeGreaterThanOrEqual(12);
    expect(fieldBox.y).toBeGreaterThanOrEqual(actionBox.y + actionBox.height);
    const trackGap = await last.evaluate((element) => {
      const pane = element.closest('section');
      if (!pane) throw new Error('Missing pane');
      return pane.getBoundingClientRect().left + pane.clientWidth - element.getBoundingClientRect().right;
    });
    expect(trackGap).toBeGreaterThanOrEqual(12);
    await last.focus();
    await expect(last).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Rimuovi riga 32', exact: true })).toBeFocused();
    await page.screenshot({
      path: testInfo.outputPath(`settings-bottom-${viewport.width}.png`),
      animations: 'disabled',
    });
    await cancel.focus();
    await expect(cancel).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Enter');
    await expect(save).toBeDisabled();
    await expect(last).toHaveCount(0);
    try {
      await saveSwitch(page, 'pomodoro');
      expect((await moduleStates(pc)).find((entry) => entry.name === 'pomodoro')?.status).toBe('off');
    } finally {
      await ensureOn(pc, 'pomodoro');
    }
  });
}

test('Desk scrollbar pill stays styleable and readable across palettes', async ({ page }) => {
  await page.goto('/desk/settings/appearance');
  await expect(page.getByRole('radio', { name: 'Scuro', exact: true })).toBeVisible();
  const radio = page.getByRole('radio', { name: 'Scuro', exact: true });
  await radio.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(radio).toBeFocused();
  await expect(radio.locator('..')).toHaveCSS('outline-style', 'solid');
  const section = page.locator('main section.overflow-y-auto');
  for (const theme of ['ink', 'paper', 'moss', 'stone', 'night', 'ember', 'lagoon']) {
    await page.evaluate((id) => document.documentElement.setAttribute('data-theme', id), theme);
    // Chrome drops the ::-webkit-scrollbar pill on any scroller that sets scrollbar-color or -width.
    const standard = await section.evaluate((pane) => {
      const style = getComputedStyle(pane);
      return { color: style.scrollbarColor, width: style.scrollbarWidth };
    });
    expect(standard, theme).toEqual({ color: 'auto', width: 'auto' });
    // The grabbed pill (70% of muted-foreground, index.css) must read against the pane.
    await section.evaluate((pane) => {
      const probe = document.createElement('span');
      probe.dataset.scrollbarProbe = '';
      probe.style.color = 'color-mix(in oklab, var(--muted-foreground) 70%, transparent)';
      pane.append(probe);
    });
    expect(await contrastRatio(section.locator('[data-scrollbar-probe]')), theme).toBeGreaterThanOrEqual(3);
    await section.locator('[data-scrollbar-probe]').evaluate((probe) => probe.remove());
  }
});

test('C6: remote module audio row shows Gira sul PC and renders no configuration form', async ({ page, pc }) => {
  const start = await pc.post(`${SERVER_URL}/__fake/node`, { data: { online: true } });
  expect(start.ok()).toBe(true);
  await expect
    .poll(async () => {
      try {
        const res = await pc.get('/trpc/nodes.state');
        return res.ok() ? await res.text() : '';
      } catch {
        return '';
      }
    }, RESTARTED)
    .toContain('"online":true');
  try {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/desk/settings/audio');
    const nav = page.getByRole('navigation', { name: 'Sezioni' });
    await expect(nav.getByRole('link', { name: /Audio.*Gira sul PC/ })).toBeVisible();
    const audioHeading = page.getByRole('heading', { level: 2, name: 'Audio' });
    await expect(audioHeading).toBeVisible();
    await expect(page.getByText('Gira sul PC: su questo server non viene avviato.')).toBeVisible();
    await expect(page.getByText(/Questo modulo non ha impostazioni/)).toBeVisible();
    await expect(page.locator('form')).toHaveCount(0);
    // Negative check: core server-local section stays writable without remote text.
    await expect(nav.getByRole('link', { name: /Aspetto/ })).not.toContainText('Gira sul PC');
  } finally {
    await pc.post(`${SERVER_URL}/__fake/node`, { data: { reset: true } });
    const expectedRole = process.env.HUB_E2E_NODE === '1' ? 'primary' : 'standalone';
    await expect
      .poll(async () => {
        try {
          const res = await pc.get('/trpc/nodes.state');
          return res.ok() ? await res.text() : '';
        } catch {
          return '';
        }
      }, RESTARTED)
      .toContain(`"role":"${expectedRole}"`);
  }
});

for (const viewport of [
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
]) {
  test(`decision 7: sticky header covers scrollport top with opaque surface at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto('/desk/settings/audio');
    const add = page.getByRole('button', { name: 'Aggiungi: Uscite audio' });
    await expect(add).toBeVisible();
    for (let row = 0; row < 28; row++) await add.click();

    const section = page.locator('main section.overflow-y-auto');
    await section.evaluate((node) => {
      node.scrollTop = 240;
    });
    await expect.poll(() => section.evaluate((node) => node.scrollTop)).toBeGreaterThanOrEqual(200);

    const metrics = await page.evaluate(() => {
      const pane = document.querySelector('main section.overflow-y-auto');
      const sticky = pane?.querySelector('header');
      if (!pane || !sticky) throw new Error('Missing settings pane or sticky header');
      const bg = getComputedStyle(sticky).backgroundColor;
      const rgbaMatch = bg.match(/rgba?\(\s*[\d.]+\s*[,\s]\s*[\d.]+\s*[,\s]\s*[\d.]+(?:\s*[,/]\s*([\d.]+))?\s*\)/);
      const alpha = rgbaMatch?.[1] === undefined ? (bg === 'transparent' ? 0 : 1) : Number.parseFloat(rgbaMatch[1]);
      return {
        gap: Math.abs(sticky.getBoundingClientRect().top - pane.getBoundingClientRect().top),
        alpha,
        bg,
      };
    });
    expect(metrics.gap).toBeLessThanOrEqual(1);
    expect(metrics.alpha).toBe(1);
  });
}

test('IA settings page holds model and cloud fields with status and privacy line, removed from core', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.goto('/desk/settings/ia');
  await expect(page.getByRole('heading', { level: 2, name: 'IA', exact: true })).toBeVisible();
  await expect(page.getByText('Stato dei modelli', { exact: true })).toBeVisible();
  await expect(page.getByText(/posta inclusa/i)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Motore locale', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Modello cloud', exact: true })).toBeVisible();
  await expect(page.getByText('Richieste in parallelo', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('ia-settings-4k.png'), animations: 'disabled' });

  await page.goto('/desk/settings/core');
  await expect(page.getByRole('heading', { name: 'Assistente', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Modello cloud', exact: true })).toHaveCount(0);
  await expect(page.getByText('Richieste in parallelo', { exact: true })).toHaveCount(0);
});

test('an action button without its own labels speaks Italian while it runs', async ({ page }) => {
  await page.goto('/desk/settings/ia');
  await page
    .getByRole('region', { name: 'Modello cloud' })
    .getByRole('button', { name: 'Aggiungi profilo', exact: true })
    .click();
  const dialog = page.locator('dialog[open]');
  // The save is never answered, so the dialog stays and its button stays pending.
  await page.route('**/trpc/*settings.save*', () => {});
  await dialog.getByRole('button', { name: 'Aggiungi profilo', exact: true }).click();
  await expect(dialog.getByRole('status').filter({ hasText: 'In corso' })).toHaveCount(1);
});

test('IA cloud profiles: presets, write-only key, immediate switch, error locks, and delete confirmation', async ({
  page,
  pc,
}) => {
  await page.setViewportSize({ width: 3840, height: 2160 });
  const input = encodeURIComponent(JSON.stringify({ module: 'ia' }));
  const initial = data(await (await pc.get(`/trpc/settings.config?input=${input}`)).json());
  const initialValue = isRecord(initial) ? initial.value : undefined;

  try {
    await page.goto('/desk/settings/ia');
    const cloudPanel = page.getByRole('region', { name: 'Modello cloud' });
    const statusPanel = page.getByRole('region', { name: 'Stato dei modelli' });

    // Empty state -> add NVIDIA preset -> incomplete notice
    await expect(cloudPanel.getByText('Nessun profilo cloud', { exact: true })).toBeVisible();
    await cloudPanel.getByRole('button', { name: 'Aggiungi profilo', exact: true }).click();
    const addDialog = page.locator('dialog[open]');
    await expect(addDialog).toBeVisible();
    await addDialog.getByRole('button', { name: 'NVIDIA', exact: true }).click();
    await addDialog.getByRole('button', { name: 'Aggiungi profilo', exact: true }).click();
    await expect(addDialog).toBeHidden();

    await expect(cloudPanel.getByRole('heading', { name: 'Profilo NVIDIA' })).toBeVisible();
    await expect(cloudPanel.getByText('NVIDIA non è ancora pronto', { exact: true })).toBeVisible();
    await expect(cloudPanel.getByText('Non impostata', { exact: true })).toBeVisible();

    // Complete NVIDIA and save live -> write-only key mask + StatusPanel updated
    const modelInput = cloudPanel.getByLabel('Modello', { exact: true });
    await modelInput.fill('z-ai/glm4.7');
    await expect(modelInput).toHaveValue('z-ai/glm4.7');
    await cloudPanel.getByRole('button', { name: 'Imposta: Chiave', exact: true }).click();
    await cloudPanel.locator('input[type="password"]').fill('nvapi-e2e-key');
    await expect(modelInput).toHaveValue('z-ai/glm4.7');
    await cloudPanel.getByRole('button', { name: 'Salva', exact: true }).click();

    await expect(cloudPanel.getByText('Impostata, non mostrata', { exact: true })).toBeVisible();
    await expect(cloudPanel.getByRole('button', { name: 'Sostituisci: Chiave', exact: true })).toBeVisible();
    await expect(statusPanel.getByText('NVIDIA · 0 / 30 al minuto', { exact: true })).toBeVisible();

    // Add Groq preset -> incomplete notice offers "Torna a NVIDIA" -> switch back immediately
    await cloudPanel.getByRole('button', { name: 'Aggiungi', exact: true }).click();
    await expect(addDialog).toBeVisible();
    await addDialog.getByRole('button', { name: 'Groq', exact: true }).click();
    await addDialog.getByRole('button', { name: 'Aggiungi profilo', exact: true }).click();
    await expect(addDialog).toBeHidden();

    await expect(cloudPanel.getByText('Groq non è ancora pronto', { exact: true })).toBeVisible();
    await cloudPanel.getByRole('button', { name: 'Torna a NVIDIA', exact: true }).click();
    await expect(cloudPanel.getByText(/Ora risponde NVIDIA\./)).toBeVisible();

    // Switch to Groq via select, complete & save, reload and verify key stays write-only
    await cloudPanel.getByRole('button', { name: /Profilo attivo:/ }).click();
    await page.getByRole('option', { name: /Groq/ }).click();
    await expect(cloudPanel.getByRole('heading', { name: 'Profilo Groq' })).toBeVisible();
    await cloudPanel.getByLabel('Modello', { exact: true }).fill('llama-3.3-70b-versatile');
    await cloudPanel.getByRole('button', { name: 'Imposta: Chiave', exact: true }).click();
    await cloudPanel.locator('input[type="password"]').fill('gsk-e2e-key');
    await cloudPanel.getByRole('button', { name: 'Salva', exact: true }).click();

    await expect(statusPanel.getByText('Groq · 0 / 30 al minuto', { exact: true })).toBeVisible();
    await page.reload();
    await expect(cloudPanel.getByText('Impostata, non mostrata', { exact: true })).toBeVisible();
    await expect(statusPanel.getByText('Groq · 0 / 30 al minuto', { exact: true })).toBeVisible();

    // Field error locks profile switch, Aggiungi, Elimina, and mode selector until Annulla
    const urlInput = cloudPanel.getByLabel('Indirizzo', { exact: true });
    await urlInput.fill('http://not-https.example/v1');
    await expect(cloudPanel.getByText("L'indirizzo deve iniziare con https://", { exact: true })).toBeVisible();
    await expect(cloudPanel.getByText('Modifiche non salvate', { exact: true })).toBeVisible();
    await expect(
      cloudPanel.getByText('Salva o annulla le modifiche prima di cambiare profilo.', { exact: true }),
    ).toBeVisible();
    await expect(cloudPanel.getByRole('button', { name: /Profilo attivo:/ })).toBeDisabled();
    await expect(cloudPanel.getByRole('button', { name: 'Aggiungi', exact: true })).toBeDisabled();
    await expect(cloudPanel.getByRole('button', { name: /Elimina/ })).toBeDisabled();
    await expect(cloudPanel.getByRole('button', { name: /Quando usarlo:/ })).toBeDisabled();
    await expect(cloudPanel.getByRole('button', { name: 'Salva', exact: true })).toBeDisabled();

    await cloudPanel.getByRole('button', { name: 'Annulla', exact: true }).click();
    await expect(urlInput).toHaveValue('https://api.groq.com/openai/v1');
    await expect(cloudPanel.getByRole('button', { name: /Profilo attivo:/ })).toBeEnabled();

    // Delete active profile shows warning, then delete remaining profile back to empty state
    await cloudPanel.getByRole('button', { name: /Elimina/ }).click();
    const deleteDialog = page.locator('dialog[open]');
    await expect(deleteDialog).toBeVisible();
    await expect(deleteDialog.getByText('È il profilo in uso', { exact: true })).toBeVisible();
    await deleteDialog.getByRole('button', { name: 'Elimina', exact: true }).click();
    await expect(deleteDialog).toBeHidden();

    await cloudPanel.getByRole('button', { name: /Profilo attivo:/ }).click();
    await page.getByRole('option', { name: /NVIDIA/ }).click();
    await expect(cloudPanel.getByRole('heading', { name: 'Profilo NVIDIA' })).toBeVisible();
    await cloudPanel.getByRole('button', { name: /Elimina/ }).click();
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByRole('button', { name: 'Elimina', exact: true }).click();
    await expect(cloudPanel.getByText('Nessun profilo cloud', { exact: true })).toBeVisible();
  } finally {
    if (isRecord(initialValue)) {
      await pc.post('/trpc/settings.save', { data: { module: 'ia', value: initialValue } });
    }
  }
});
