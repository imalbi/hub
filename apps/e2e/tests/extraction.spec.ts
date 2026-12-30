import { readFile } from 'node:fs/promises';
import { test, expect, type APIRequestContext, type Page, type Locator } from './fixtures.ts';
import { DECK_STATE, PC_URL, PHONE_URL, SERVER_URL } from './hosts.ts';
import { animationsIn, dockOf } from './dock.ts';
import { answerQueries } from './desktop.ts';
import { deskRem } from './desk-scale.ts';

const day = '2026-12-02';
async function fixture(pc: APIRequestContext, data = {}) {
  expect((await pc.post(`${SERVER_URL}/__fake/extraction`, { data })).ok()).toBeTruthy();
}
async function clearPending(pc: APIRequestContext) {
  const result: { result: { data: { review: { id: string } }[] } } = await (
    await pc.get('/trpc/extraction.pending')
  ).json();
  for (const item of result.result.data) await pc.post('/trpc/extraction.reject', { data: { id: item.review.id } });
}
async function preview(pc: APIRequestContext) {
  expect(
    (
      await pc.post('/trpc/extraction.preview', {
        data: { kind: 'mail', source: 'mail-messages', id: 'fixture:1' },
      })
    ).ok(),
  ).toBeTruthy();
}
async function openProposals(page: Page, route: string) {
  // The page reads the proposals every 15 seconds: its clock moves there instead of waiting.
  await page.clock.fastForward(15_000);
  if (route === 'desk') {
    const dock = dockOf(page);
    const chip = dock.getByRole('button', { name: /^Proposte:/ });
    if ((await chip.getAttribute('aria-expanded')) !== 'true') await chip.click();
    await dock.getByRole('button', { name: 'Vedi tutte', exact: true }).click();
  } else await page.getByRole('button', { name: /^Proposte:/ }).click();
}
async function notes(pc: APIRequestContext) {
  const result: { result: { data: { id: string; text: string; about: { id: string } | null }[] } } = await (
    await pc.get('/trpc/notes.open')
  ).json();
  return result.result.data.filter((note) => note.about?.id === 'fixture:1');
}
async function events(pc: APIRequestContext) {
  const result: { result: { data: { id: string; title: string }[] } } = await (
    await pc.get('/trpc/calendar.range', { params: { input: JSON.stringify({ from: day, to: day }) } })
  ).json();
  return result.result.data.filter((event) => event.title === 'Colloquio fixture');
}
async function hold(page: Page) {
  await page.getByRole('button', { name: 'Tieni premuto per confermare', exact: true }).press('Space', { delay: 950 });
}
async function withinViewport(dialog: Locator, width: number) {
  await expect.poll(() => dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.x).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
}

for (const [route, width, height] of [
  ['desk', 3840, 2160],
  ['deck', 375, 812],
] as const) {
  test(`explicit extraction, immutable edit/reject, live records and stale re-review on ${route} ${width}x${height}`, async ({
    page,
    pc,
  }) => {
    await page.setViewportSize({ width, height });
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
    await fixture(pc, { version: route });
    // The responsive owner consumer is reachable at /deck on loopback; a LAN deck remains forbidden below.
    await page.addInitScript(() => localStorage.setItem('hub.token', 'fixture-owner'));
    await page.clock.install();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    let scripts = 0;
    page.on('dialog', async (dialog) => {
      scripts++;
      await dialog.dismiss();
    });
    try {
      await clearPending(pc);
      await preview(pc);
      await page.goto(`${PC_URL}/${route}`);
      await openProposals(page, route);
      const dialog = page.getByRole('dialog', { name: 'Estrai record', exact: true });
      const note = dialog.getByRole('region', { name: 'Nota', exact: true });
      const event = dialog.getByRole('region', { name: 'Evento', exact: true });
      await expect(note.getByRole('status')).toHaveText('Da rivedere');
      expect(await notes(pc)).toHaveLength(0);
      expect(await events(pc)).toHaveLength(0);
      await note.getByRole('link', { name: 'Apri record', exact: true }).first().click();
      const source = page.getByRole('dialog', { name: 'Apri record', exact: true });
      await expect(source).toContainText('<script>alert("hostile")</script>');
      await source.getByRole('button', { name: 'Chiudi estrazione' }).click();
      expect(scripts).toBe(0);
      await withinViewport(dialog, width);
      await note.getByRole('button', { name: 'Modifica proposta' }).click();
      await note.getByRole('textbox', { name: 'Contenuto' }).fill('Porta documento rivisto');
      await note.getByRole('button', { name: 'Salva revisione' }).click();
      await expect(note.getByText('Porta documento rivisto', { exact: true })).toBeVisible();
      await event.getByRole('button', { name: 'Rifiuta proposta' }).click();
      await expect(event.getByRole('status')).toHaveText('Rifiutata');
      expect(await events(pc)).toHaveLength(0);
      await note.getByRole('button', { name: 'Conferma proposta' }).click();
      await hold(page);
      await expect(note.getByRole('status')).toHaveText('Eseguita');
      expect((await notes(pc)).map((item) => item.text)).toEqual(['Porta documento rivisto']);
      await note.getByRole('link', { name: 'Apri record', exact: true }).last().click();
      const live = page.getByRole('dialog', { name: 'Apri record', exact: true });
      await expect(live).toContainText('Porta documento rivisto');
      await withinViewport(live, width);
      await live.getByRole('button', { name: 'Chiudi estrazione' }).click();
      await preview(pc);
      await expect(note.getByRole('status')).toHaveText('Eseguita');
      await expect(event.getByRole('status')).toHaveText('Rifiutata');
      expect(await notes(pc)).toHaveLength(1);
      // Changed source gets a fresh review; a second change while a hold is pending prevents every write.
      await fixture(pc, { changed: true });
      await dialog.getByRole('button', { name: 'Chiudi estrazione', exact: true }).first().click();
      await preview(pc);
      await openProposals(page, route);
      await expect(event.getByRole('status')).toHaveText('Da rivedere');
      await event.getByRole('button', { name: 'Conferma proposta' }).click();
      await fixture(pc);
      await hold(page);
      await dialog.getByRole('button', { name: 'Aggiorna esiti' }).click();
      await expect(event.getByRole('alert')).toContainText('Sorgente o record cambiato');
      await expect(event.getByRole('button', { name: 'Conferma proposta' })).toBeDisabled();
      expect(await events(pc)).toHaveLength(0);
      await fixture(pc, { changed: true });
      await dialog.getByRole('button', { name: 'Chiudi estrazione', exact: true }).first().click();
      await preview(pc);
      await openProposals(page, route);
      await expect(event.getByRole('button', { name: 'Conferma proposta' })).toBeEnabled();
      await event.getByRole('button', { name: 'Conferma proposta' }).click();
      await hold(page);
      await expect(event.getByRole('status')).toHaveText('Eseguita');
      await expect(note.getByRole('status')).toHaveText('Da rivedere');
      expect(await events(pc)).toHaveLength(1);
      expect(await notes(pc)).toHaveLength(1);
      await event.getByRole('link', { name: 'Apri record', exact: true }).last().click();
      await expect(live).toContainText('Colloquio fixture · 2026-12-02 · 10:00 · 11:00');
      await live.getByRole('button', { name: 'Chiudi estrazione' }).click();
      expect(scripts).toBe(0);
      // The refused confirmation above is a real error on the wire, and the only one.
      expect(errors).toEqual(['Failed to load resource: the server responded with a status of 409 (Conflict)']);
    } finally {
      await page.close();
      for (const item of await notes(pc)) await pc.post('/trpc/notes.remove', { data: { id: item.id } });
      for (const item of await events(pc)) await pc.post('/trpc/calendar.remove', { data: { id: item.id } });
      await clearPending(pc);
      await fixture(pc);
      await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
    }
  });
}

test('a record that cannot be read is not reported as missing', async ({ page, pc }) => {
  test.slow();
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await fixture(pc, { version: 'record-errors' });
  await page.addInitScript(() => localStorage.setItem('hub.token', 'fixture-owner'));
  const failed = 'Impossibile leggere il record. Riprova.';
  const missing = 'Record non disponibile o eliminato.';
  try {
    await clearPending(pc);
    await preview(pc);
    await page.goto(`${PC_URL}/desk`);
    await openProposals(page, 'desk');
    const dialog = page.getByRole('dialog', { name: 'Estrai record', exact: true });
    const note = dialog.getByRole('region', { name: 'Nota', exact: true });
    const event = dialog.getByRole('region', { name: 'Evento', exact: true });
    const record = page.getByRole('dialog', { name: 'Apri record', exact: true });
    const close = () => record.getByRole('button', { name: 'Chiudi estrazione' }).click();
    await event.getByRole('button', { name: 'Conferma proposta' }).click();
    await hold(page);
    await expect(event.getByRole('status')).toHaveText('Eseguita');
    for (const [link, procedure, empty] of [
      [note.getByRole('link', { name: 'Apri record', exact: true }).first(), 'extraction.source', null],
      [event.getByRole('link', { name: 'Apri record', exact: true }).last(), 'calendar.range', []],
    ] as const) {
      await answerQueries(page, {}, [procedure]);
      await link.click();
      // The calendar query retries three times with a back-off before it reports the failure.
      await expect(record.getByRole('alert')).toHaveText(failed, { timeout: 15_000 });
      await expect(record).not.toContainText(missing);
      await close();
      await page.unrouteAll({ behavior: 'wait' });
      await answerQueries(page, { [procedure]: empty });
      await link.click();
      await expect(record.getByRole('status')).toHaveText(missing);
      await close();
      await page.unrouteAll({ behavior: 'wait' });
    }
  } finally {
    await page.close();
    for (const item of await events(pc)) await pc.post('/trpc/calendar.remove', { data: { id: item.id } });
    await clearPending(pc);
    await fixture(pc);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('the compact proposal card limits rows to three and opens every pending review', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await clearPending(pc);
    for (const version of ['dock-first', 'dock-second']) {
      await fixture(pc, { version });
      await preview(pc);
    }
    await page.goto('/desk');
    const dock = dockOf(page);
    await dock.getByRole('button', { name: 'Proposte: 4', exact: true }).click();
    await expect(dock.getByRole('button', { name: 'Scarta', exact: true })).toHaveCount(3);
    await expect(dock.getByText('Altre 1 in attesa', { exact: true })).toBeVisible();
    await dock.getByRole('button', { name: 'Vedi tutte', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Estrai record', exact: true });
    await expect(dialog.getByRole('region')).toHaveCount(4);
  } finally {
    await page.close();
    await clearPending(pc);
    await fixture(pc);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('a dismissed dock proposal leaves without animation under reduced motion', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await clearPending(pc);
    // Own versions: the compact test above rejects dock-first and dock-second, and a rejected review is not proposed again.
    for (const version of ['dismiss-first', 'dismiss-second']) {
      await fixture(pc, { version });
      await preview(pc);
    }
    const dock = dockOf(page);
    const dismiss = page.getByRole('button', { name: 'Scarta', exact: true });
    // The exit is short and starts after the server answers: watch for the row turning inert while it still animates.
    const watchExit = () =>
      page.evaluate(() => {
        const seen = { exits: 0 };
        Object.assign(window, { seen });
        new MutationObserver((records) => {
          for (const record of records)
            if (record.target instanceof Element && record.target.hasAttribute('inert'))
              seen.exits += record.target.getAnimations({ subtree: true }).length;
        }).observe(document.querySelector('[data-desk-dock]') ?? document.body, {
          attributes: true,
          attributeFilter: ['inert'],
          subtree: true,
        });
      });
    const exits = () => page.evaluate(() => Reflect.get(window, 'seen').exits);
    async function dismissFirst() {
      await page.goto('/desk');
      await dock.getByRole('button', { name: /^Proposte:/ }).click();
      await expect(dismiss).toHaveCount(3);
      await expect.poll(() => animationsIn(page, '[data-desk-dock]')).toBe(0);
      await watchExit();
      const rejected = page.waitForResponse(/extraction\.reject/);
      await dismiss.first().click();
      await rejected;
    }
    await dismissFirst();
    expect(await exits()).toBe(0);
  } finally {
    await page.close();
    await clearPending(pc);
    await fixture(pc);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('paired LAN deck cannot select, read, preview or confirm extraction', async ({ browser, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  const state: { origins: { localStorage: { name: string; value: string }[] }[] } = JSON.parse(
    await readFile(DECK_STATE, 'utf8'),
  );
  const token = state.origins.flatMap((origin) => origin.localStorage).find((item) => item.name === 'hub.token')?.value;
  expect(token).toBeTruthy();
  const phone = await browser.newContext({
    baseURL: PHONE_URL,
    storageState: DECK_STATE,
    viewport: { width: 375, height: 812 },
  });
  try {
    const page = await phone.newPage();
    await page.goto('/deck');
    await expect(page.getByRole('button', { name: /^Audio: Cuffie/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Proposte:/ })).toHaveCount(0);
    const headers = { authorization: `Bearer ${token}` };
    const source = { kind: 'mail', source: 'mail-messages', id: 'fixture:1' };
    for (const path of ['source', 'reviews']) {
      const result = await phone.request.get(`/trpc/extraction.${path}`, {
        headers,
        params: { input: JSON.stringify(path === 'source' ? source : { ids: [] }) },
      });
      expect(result.status()).toBe(403);
    }
    for (const [path, data] of [
      ['sources', { kind: 'mail', query: 'Fixture' }],
      ['preview', source],
      ['edit', { id: 'a'.repeat(64), input: {} }],
      ['reject', { id: 'a'.repeat(64) }],
      ['request', { id: 'a'.repeat(64) }],
    ] as const) {
      expect((await phone.request.post(`/trpc/extraction.${path}`, { headers, data })).status()).toBe(403);
    }
  } finally {
    await phone.close();
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
]) {
  test(`proposals use the dock without an extraction lane at ${viewport.width}x${viewport.height}`, async ({
    page,
    pc,
  }) => {
    await page.setViewportSize(viewport);
    await fixture(pc, { version: `geometry-${viewport.width}` });
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
    try {
      await preview(pc);
      for (const path of ['/desk/devices', '/desk/settings/core']) {
        await page.goto(path);
        await expect(dockOf(page).getByRole('button', { name: /^Proposte:/ })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Estrai record', exact: true })).toHaveCount(0);
        const right = await page.locator('[data-page-surface]').evaluate((node) => node.getBoundingClientRect().right);
        expect(viewport.width - right).toBe(2 * deskRem(viewport.width));
        await openProposals(page, 'desk');
        const dialog = page.getByRole('dialog', { name: 'Estrai record', exact: true });
        await expect(dialog).toBeVisible();
        await withinViewport(dialog, viewport.width);
        await page.keyboard.press('Escape');
        await expect(dialog).not.toBeVisible();
      }
    } finally {
      await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
    }
    await page.reload();
    await expect(dockOf(page).getByRole('button', { name: /^Proposte:/ })).toHaveCount(0);
  });
}
