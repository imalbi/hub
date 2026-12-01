import { readFile } from 'node:fs/promises';
import { test, expect, type APIRequestContext, type Page, type Locator } from './fixtures.ts';
import { DECK_STATE, PC_URL, PHONE_URL, SERVER_URL } from './hosts.ts';
import { deskRem } from './desk-scale.ts';

const day = '2026-12-02';
async function fixture(pc: APIRequestContext, data = {}) {
  expect((await pc.post(`${SERVER_URL}/__fake/extraction`, { data })).ok()).toBeTruthy();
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
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
    await fixture(pc, { version: route });
    // The responsive owner consumer is reachable at /deck on loopback; a LAN deck remains forbidden below.
    await page.addInitScript(() => localStorage.setItem('hub.token', 'fixture-owner'));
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
      await page.goto(`${PC_URL}/${route}`);
      await page.getByRole('button', { name: 'Estrai record', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Estrai record', exact: true });
      await expect(dialog.getByRole('button', { name: 'Anteprima', exact: true })).toHaveCount(0);
      await dialog.getByRole('textbox', { name: 'Cerca sorgente' }).fill('Fixture');
      await dialog.getByRole('button', { name: 'Cerca', exact: true }).click();
      await dialog.getByRole('button', { name: 'Fixture colloquio', exact: true }).click();
      await expect(dialog.getByRole('button', { name: 'Fixture colloquio', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await dialog.getByRole('button', { name: 'Anteprima', exact: true }).click();
      const note = dialog.getByRole('region', { name: 'Nota', exact: true });
      const event = dialog.getByRole('region', { name: 'Evento', exact: true });
      await expect(note.getByRole('status')).toHaveText('Da rivedere');
      expect(await notes(pc)).toHaveLength(0);
      expect(await events(pc)).toHaveLength(0);
      await dialog.getByRole('button', { name: 'Leggi sorgente aggiornata' }).click();
      await expect(dialog.getByRole('region', { name: 'Sorgente selezionata' })).toContainText(
        '<script>alert("hostile")</script>',
      );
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
      await dialog.getByRole('button', { name: 'Anteprima', exact: true }).click();
      await expect(note.getByRole('status')).toHaveText('Eseguita');
      await expect(event.getByRole('status')).toHaveText('Rifiutata');
      expect(await notes(pc)).toHaveLength(1);
      // Changed source gets a fresh review; a second change while a hold is pending prevents every write.
      await fixture(pc, { changed: true });
      await dialog.getByRole('button', { name: 'Anteprima', exact: true }).click();
      await expect(event.getByRole('status')).toHaveText('Da rivedere');
      await event.getByRole('button', { name: 'Conferma proposta' }).click();
      await fixture(pc);
      await hold(page);
      await dialog.getByRole('button', { name: 'Aggiorna esiti' }).click();
      await expect(event.getByRole('alert')).toContainText('Sorgente o record cambiato');
      await expect(event.getByRole('button', { name: 'Conferma proposta' })).toBeDisabled();
      expect(await events(pc)).toHaveLength(0);
      await fixture(pc, { changed: true });
      await dialog.getByRole('button', { name: 'Anteprima', exact: true }).click();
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
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      for (const item of await notes(pc)) await pc.post('/trpc/notes.remove', { data: { id: item.id } });
      for (const item of await events(pc)) await pc.post('/trpc/calendar.remove', { data: { id: item.id } });
      await fixture(pc);
      await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
    }
  });
}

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
    await expect(page.getByRole('button', { name: 'Estrai record' })).toHaveCount(0);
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
  test(`floating extraction clears fill surfaces at ${viewport.width}x${viewport.height}`, async ({
    page,
    pc,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await fixture(pc);
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
    try {
      for (const path of ['/desk/devices', '/desk/settings/core']) {
        await page.goto(path);
        const surface = page.locator('[data-page-surface]');
        const orb = page.getByRole('button', { name: 'Estrai record', exact: true });
        await expect(surface).toBeVisible();
        await expect(orb).toBeVisible();
        const frame = await surface.boundingBox();
        const button = await orb.boundingBox();
        expect(frame).not.toBeNull();
        expect(button).not.toBeNull();
        if (!frame || !button) throw new Error('Missing extraction geometry');
        expect(button.width).toBe(2.75 * deskRem(viewport.width));
        expect(button.height).toBe(2.75 * deskRem(viewport.width));
        expect(button.x + button.width).toBeLessThanOrEqual(viewport.width);
        expect(button.y + button.height).toBeLessThanOrEqual(viewport.height);
        expect.soft(button.x - (frame.x + frame.width)).toBeGreaterThanOrEqual(deskRem(viewport.width));
        await orb.focus();
        await expect(orb).toBeFocused();
        await orb.evaluate((button) => button.blur());
        await page.mouse.move(0, 0);
        await page.screenshot({
          path: testInfo.outputPath(`${path.replaceAll('/', '-')}-${viewport.width}.png`),
          animations: 'disabled',
        });
        await orb.click();
        const dialog = page.getByRole('dialog', { name: 'Estrai record', exact: true });
        await expect(dialog).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(dialog).not.toBeVisible();
      }
    } finally {
      await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
    }
    await page.reload();
    await expect(page.getByRole('button', { name: 'Estrai record', exact: true })).toHaveCount(0);
    const right = await page.locator('[data-page-surface]').evaluate((node) => node.getBoundingClientRect().right);
    expect(viewport.width - right).toBe(2 * deskRem(viewport.width));
  });
}
