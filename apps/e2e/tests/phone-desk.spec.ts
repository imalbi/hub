import { clean, seed } from './calendar-data.ts';
import { answerQueries, pairDevice, revokeDevices } from './desktop.ts';
import { expect, TEST_NOW, test } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';

const PHONE = { width: 390, height: 844 };
const SHOTS_DIR = process.env.HUB_E2E_SHOTS;

async function shot(page: import('@playwright/test').Page, name: string) {
  if (SHOTS_DIR) await page.screenshot({ path: `${SHOTS_DIR}/${name}.png`, fullPage: true });
}
const DESKTOP = { width: 1280, height: 800 };

async function expectNoHorizontalOverflow(page: import('@playwright/test').Page, label: string) {
  const fit = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(
    fit.scrollWidth,
    `${label}: scrollWidth=${fit.scrollWidth} > clientWidth=${fit.clientWidth}`,
  ).toBeLessThanOrEqual(fit.clientWidth);
}

test.beforeEach(async ({ page, pc }) => {
  await page.setViewportSize(PHONE);
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await seed(pc);
});

test.afterEach(async ({ pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  await clean(pc);
});

test('B1: four core public phone pages and Desk zones have zero horizontal overflow at 390x844', async ({ page }) => {
  await page.goto('/desk');
  await expect(page.getByRole('heading', { level: 1, name: 'Home' })).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk');

  await page.goto('/desk/calendar');
  await expect(page.getByRole('heading', { level: 1, name: 'Calendario' })).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk/calendar');

  await page.goto('/desk/system');
  await expect(page.locator('nav[aria-label="Zone"]')).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk/system');

  await page.goto('/desk/media');
  await expect(page.locator('nav[aria-label="Zone"]')).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk/media');

  await page.goto('/desk/devices');
  await expect(page.locator('nav[aria-label="Zone"]')).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk/devices');

  await page.goto('/desk/assistant');
  await expect(page.getByRole('tab', { name: 'Chat' })).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk/assistant?tab=chat');

  await page.getByRole('tab', { name: /Inbox/ }).click();
  await expect(page).toHaveURL(/\/desk\/assistant\?tab=inbox/);
  await expectNoHorizontalOverflow(page, '/desk/assistant?tab=inbox');
});

test('Nav C: bottom pill opens page Sheet without visible X, closes on Escape, and has no music controls', async ({
  page,
}) => {
  await page.goto('/desk');
  const pill = page.locator('nav[aria-label="Zone"]');
  await expect(pill).toBeVisible();
  await expect(pill.getByRole('button', { name: /Riproduci|Pausa/i })).toHaveCount(0);

  await pill.getByRole('button', { name: 'Cambia pagina: Home' }).click();
  const sheet = page.getByRole('dialog', { name: 'Pagine' });
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('[data-sheet-grip]')).toBeVisible();

  const closeButton = sheet.getByRole('button', { name: 'Chiudi' });
  await expect(closeButton).toHaveCount(1);
  const closeBox = await closeButton.boundingBox();
  expect(closeBox?.width ?? 0).toBeLessThanOrEqual(2);
  expect(closeBox?.height ?? 0).toBeLessThanOrEqual(2);

  await sheet.getByRole('link', { name: 'Calendario' }).click();
  await expect(page).toHaveURL(/\/desk\/calendar/);
  await expect(sheet).toHaveCount(0);

  await pill.getByRole('button', { name: 'Cambia pagina: Calendario' }).click();
  await expect(page.getByRole('dialog', { name: 'Pagine' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Pagine' })).toHaveCount(0);
});

test('Nav D: the page Sheet ends with Deck, which opens the deck layout', async ({ page }, testInfo) => {
  await page.goto('/desk');
  const pill = page.locator('nav[aria-label="Zone"]');
  await pill.getByRole('button', { name: 'Cambia pagina: Home' }).click();
  const sheet = page.getByRole('dialog', { name: 'Pagine' });
  await expect(sheet).toBeVisible();
  const links = sheet.getByRole('link');
  await expect(links.last()).toHaveText('Deck');
  // Sistema stays a desk page: on the phone the menu leaves it out (owner, 2026-12-22).
  await expect(sheet.getByRole('link', { name: 'Impostazioni' })).toBeVisible();
  await expect(sheet.getByRole('link', { name: 'Sistema' })).toHaveCount(0);
  await expect(links.last()).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath('sheet.png') });
  await links.last().click();
  await expect(page).toHaveURL(/\/deck$/);
  await expect(sheet).toHaveCount(0);
});

test('Decision 8: EventDialog morphs between bottom Sheet and centered Dialog across 48rem resize preserving input', async ({
  page,
}) => {
  await page.goto('/desk/calendar');
  await page.getByRole('button', { name: 'Nuovo evento' }).click();

  const dialog = page.getByRole('dialog', { name: 'Nuovo evento' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-sheet-grip]')).toBeVisible();

  const titleInput = dialog.getByRole('textbox').first();
  await titleInput.fill('Prova resize mantenuta');

  await page.setViewportSize(DESKTOP);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-sheet-grip]')).toHaveCount(0);
  await expect(titleInput).toHaveValue('Prova resize mantenuta');

  await page.setViewportSize(PHONE);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-sheet-grip]')).toBeVisible();
  await expect(titleInput).toHaveValue('Prova resize mantenuta');
});

test('Decisions 9-10: /chat redirects to /desk/assistant and typing in Inbox pill switches to Chat', async ({
  page,
}) => {
  await page.goto('/chat');
  await expect(page).toHaveURL(/\/desk\/assistant/);

  await page.goto('/desk/assistant?tab=inbox');
  const pillComposer = page.locator('nav[aria-label="Zone"]').getByPlaceholder('Chiedi a Hub');
  await expect(pillComposer).toBeVisible();

  await pillComposer.fill('Ciao dal telefono');
  await expect(page).toHaveURL(/\/desk\/assistant\?tab=chat/);
  await expect(page.getByRole('tab', { name: 'Chat' })).toHaveAttribute('aria-selected', 'true');
  await expect(pillComposer).toHaveValue('Ciao dal telefono');
});

test('a long phone Calendario agenda scrolls and its last day clears the bottom pill', async ({ page, pc }) => {
  const days = Array.from({ length: 15 }, (_, index) => `2026-11-${String(15 + index).padStart(2, '0')}`);
  for (const [index, day] of days.entries()) {
    await pc.post('/trpc/calendar.add', {
      data: { title: `Lungo ${index}`, day, start: '10:00' },
      headers: { 'content-type': 'application/json' },
    });
  }
  await page.goto('/desk/calendar?day=2026-11-15');
  const last = page.getByText('Lungo 14', { exact: true });
  await expect(last).toBeAttached();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  const scroller = (await page.locator('[data-page-surface] .overflow-y-auto').boundingBox())!;
  expect([scroller.x, scroller.width]).toEqual([0, PHONE.width]);
  const box = await last.boundingBox();
  if (!box) throw new Error('last agenda row has no box');
  const covered = await page.evaluate(
    ({ x, y }) => !document.elementFromPoint(x, y)?.textContent?.includes('Lungo 14'),
    { x: box.x + box.width / 2, y: box.y + box.height / 2 },
  );
  expect(covered).toBe(false);
});

test('phone Oggi lists each today Post-it once, keeps empty-state false, and keeps upcoming Post-its', async ({
  page,
  pc,
}) => {
  await clean(pc);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.clock.setFixedTime(TEST_NOW);
  const localIso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = localIso(TEST_NOW);
  const tomorrowDate = new Date(TEST_NOW);
  tomorrowDate.setDate(TEST_NOW.getDate() + 1);
  const tomorrow = localIso(tomorrowDate);

  const json = { 'content-type': 'application/json' };
  await pc.post('/trpc/notes.add', { data: { text: 'Solo oggi telefono', forDay: today }, headers: json });
  await pc.post('/trpc/notes.add', { data: { text: 'Nota domani telefono', forDay: tomorrow }, headers: json });

  await page.goto('/desk');
  const todaySection = page.locator('section', { has: page.getByRole('heading', { name: 'In programma' }) });
  await expect(todaySection.getByText('Solo oggi telefono')).toHaveCount(1);
  await expect(todaySection.getByText('Niente in programma per oggi.')).toHaveCount(0);

  const upcomingSection = page.locator('section', { has: page.getByRole('heading', { name: 'Prossimi giorni' }) });
  await expect(upcomingSection.getByText('Nota domani telefono')).toHaveCount(1);
});

test('a bottom sheet covers the page down to the keyboard and leaves room for the ring of its first field', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/desk');
  await page.getByRole('button', { name: 'Aggiungi', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Nuovo post-it' });
  const field = sheet.getByRole('textbox').first();
  await expect(field).toBeFocused();
  // What `trackKeyboardInset` writes when the iPhone keyboard is open; Chromium has none.
  await page.evaluate(() => document.documentElement.style.setProperty('--keyboard-inset', '330px'));
  const measure = () =>
    sheet.evaluate((dialog) => {
      const panel = dialog.querySelector('[data-modal-panel]');
      const input = dialog.querySelector('textarea');
      const body = panel?.querySelector('.overflow-y-auto');
      if (!panel || !input || !body) return null;
      return {
        surfaceBottom: Math.round(panel.getBoundingClientRect().bottom),
        contentBottom: Math.round(body.getBoundingClientRect().bottom),
        ringRoom: Math.round(input.getBoundingClientRect().top - body.getBoundingClientRect().top),
      };
    });
  // The surface goes on behind the keyboard, what is written stays above it.
  await expect.poll(async () => (await measure())?.surfaceBottom).toBe(812);
  const box = await measure();
  expect(box?.contentBottom).toBeLessThanOrEqual(812 - 330);
  expect(box?.ringRoom).toBeGreaterThanOrEqual(4);
  await page.screenshot({ path: testInfo.outputPath('sheet-keyboard.png') });
});

test('Impostazioni on the phone is one reduced page: this phone, the PC and the modules to check', async ({ page }) => {
  await page.route(/\/trpc\/[^?]*(settings\.modules|wake\.targets|push\.status)/, async (route) => {
    const names = new URL(route.request().url()).pathname.replace('/trpc/', '').split(',');
    const response = await route.fetch();
    const body: unknown[] = await response.json();
    const row = (name: string, status: string, reason?: string) => ({ name, kind: 'public', status, reason });
    const fakes: Record<string, unknown> = {
      'settings.modules': [
        row('calendar', 'on'),
        row('jobs', 'off'),
        row('audio', 'off', 'other-node'),
        row('system', 'failed'),
      ],
      'wake.targets': ['pc-main'],
      'push.status': { device: true, subscribed: false },
    };
    const json = body.map((reply, i) => {
      const name = names[i] ?? '';
      return name in fakes ? { result: { data: fakes[name] } } : reply;
    });
    await route.fulfill({ response, json });
  });
  // Any settings address lands here on a phone.
  await page.goto('/desk/settings/core');
  await expect(page.getByRole('heading', { level: 1, name: 'Impostazioni' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Sezioni' })).toHaveCount(0);

  const phone = page.getByRole('region', { name: 'Questo telefono' });
  await expect(phone.getByRole('switch', { name: 'Notifiche' })).not.toBeChecked();
  const look = phone.getByRole('button', { name: /^Aspetto/ });
  await look.click();
  await page.getByRole('option', { name: 'Chiaro', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme-mode', 'light');
  await look.click();
  await page.getByRole('option', { name: 'Scuro', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme-mode', 'dark');

  const pc = page.getByRole('region', { name: 'PC', exact: true });
  await expect(pc.getByText('Spento')).toBeVisible();
  await expect(pc.getByRole('button', { name: 'Invia segnale' })).toBeVisible();

  // What did not start comes first; what runs on the other machine is not a problem.
  const rows = page.getByRole('region', { name: 'Moduli da guardare' }).getByRole('listitem');
  await expect(rows).toHaveText([/Non avviato$/, /Spento$/]);
  await expect(page.getByText('Moduli, Catalogo, IA e chiavi si cambiano dal PC.')).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk/settings');
  if (process.env.HUB_E2E_SHOTS) await page.screenshot({ path: `${process.env.HUB_E2E_SHOTS}/ImpostazioniTel.png` });

  // The desk keeps its list.
  await page.setViewportSize(DESKTOP);
  await expect(page.getByRole('navigation', { name: 'Sezioni' })).toBeVisible();
});

test('Impostazioni on the phone still offers this phone and a retry when the modules cannot be read', async ({
  page,
}) => {
  let broken = true;
  await page.route(/\/trpc\/[^?]*settings\.modules/, async (route) => {
    if (!broken) return route.continue();
    const names = new URL(route.request().url()).pathname.replace('/trpc/', '').split(',');
    const error = {
      error: { message: 'down', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } },
    };
    const response = await route.fetch();
    const body: unknown[] = await response.json();
    return route.fulfill({
      status: 207,
      json: body.map((reply, i) => (names[i] === 'settings.modules' ? error : reply)),
    });
  });
  await page.goto('/desk/settings');
  const modules = page.getByRole('region', { name: 'Moduli da guardare' });
  await expect(modules.getByText('Impostazioni non disponibili')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('region', { name: 'Questo telefono' })).toBeVisible();
  broken = false;
  await modules.getByRole('button', { name: 'Riprova' }).click();
  await expect(page.getByText('Impostazioni non disponibili')).toHaveCount(0);
});

test('Dispositivi on the phone lists devices and tokens, marks this phone without Revoca, and offers nothing to connect', async ({
  page,
}) => {
  const now = Date.now();
  await answerQueries(page, {
    'devices.list': [
      {
        id: 1,
        name: 'Telefono',
        scope: 'owner-desk',
        pcAccess: true,
        current: true,
        createdAt: now - 10 * 86_400_000,
        lastSeenAt: now,
        lastSeenIp: '192.0.2.10',
        expiresAt: now + 80 * 86_400_000,
      },
      {
        id: 2,
        name: 'Deck in cucina',
        scope: 'deck',
        pcAccess: false,
        current: false,
        createdAt: now - 10 * 86_400_000,
        lastSeenAt: now - 2 * 3_600_000,
        lastSeenIp: '192.0.2.11',
        expiresAt: now + 80 * 86_400_000,
      },
      {
        id: 3,
        name: 'Portatile',
        scope: 'owner-desk',
        pcAccess: false,
        current: false,
        createdAt: now - 10 * 86_400_000,
        lastSeenAt: now - 3 * 86_400_000,
        lastSeenIp: '192.0.2.12',
        expiresAt: now + 80 * 86_400_000,
      },
      {
        id: 4,
        name: 'Vecchio tablet',
        scope: 'deck',
        pcAccess: false,
        current: false,
        createdAt: now - 50 * 86_400_000,
        lastSeenAt: now - 41 * 86_400_000,
        lastSeenIp: '192.0.2.13',
        expiresAt: now + 40 * 86_400_000,
      },
    ],
    'agents.list': [{ id: 1, name: 'Agent portatile', pcAccess: false, createdAt: now - 10 * 86_400_000 }],
    'agents.calls': [
      { id: 1, agentId: 1, action: 'media.playPause', createdAt: new Date(now - 3 * 86_400_000).toISOString() },
    ],
  });

  await page.goto('/desk/devices');
  await expect(page.getByRole('heading', { level: 1, name: 'Dispositivi' })).toBeVisible();

  const access = page.getByRole('region', { name: 'Chi ha accesso' });
  await expect(access).toBeVisible();
  const thisRow = access.getByRole('listitem').filter({ hasText: 'Telefono' });
  await expect(thisRow.getByText('Questo telefono', { exact: true })).toBeVisible();
  await expect(thisRow.getByRole('button', { name: /revocare/i })).toHaveCount(0);
  await expect(
    access
      .getByRole('listitem')
      .filter({ hasText: 'Deck in cucina' })
      .getByRole('button', { name: 'Tieni premuto per revocare Deck in cucina' }),
  ).toBeVisible();
  await expect(
    access
      .getByRole('listitem')
      .filter({ hasText: 'Portatile' })
      .getByRole('button', { name: 'Tieni premuto per revocare Portatile' }),
  ).toBeVisible();
  await expect(
    access
      .getByRole('listitem')
      .filter({ hasText: 'Vecchio tablet' })
      .getByRole('button', { name: 'Tieni premuto per revocare Vecchio tablet' }),
  ).toBeVisible();

  // The asking device is an owner-desk token on a phone: it gets the phone icon, not the desktop one.
  const icon = (name: string) =>
    access.getByRole('listitem').filter({ hasText: name }).locator('svg').first().innerHTML();
  expect(await icon('Telefono')).toBe(await icon('Deck in cucina'));
  expect(await icon('Telefono')).not.toBe(await icon('Portatile'));

  const agents = page.getByRole('region', { name: 'Agent da un altro PC' });
  await expect(agents.getByText('Agent portatile', { exact: true })).toBeVisible();
  await expect(agents.getByText('Token', { exact: true })).toBeVisible();
  await expect(agents.getByText('Ultima chiamata: 3 g fa', { exact: true })).toBeVisible();
  await expect(agents.getByRole('button', { name: 'Tieni premuto per revocare Agent portatile' })).toBeVisible();

  // Nothing to connect, no IP, no expiry date, no PC-access switch.
  for (const label of ['Genera codice', 'Collega un computer', 'Mostra QR', 'Copia comando', 'Crea token']) {
    await expect(page.getByRole('button', { name: label })).toHaveCount(0);
  }
  await expect(page.getByLabel('Nome agente')).toHaveCount(0);
  await expect(page.getByRole('switch')).toHaveCount(0);
  await expect(page.getByText(/192\.0\.2\./)).toHaveCount(0);
  await expect(page.getByText(/Abbinamento valido fino al/)).toHaveCount(0);

  await expect(
    page.getByText(
      "Per collegare un telefono o un computer, e per dare o togliere l'uso del PC, apri Dispositivi sul PC.",
    ),
  ).toBeVisible();
  await expectNoHorizontalOverflow(page, '/desk/devices');
  if (process.env.HUB_E2E_SHOTS) {
    await page.screenshot({ path: `${process.env.HUB_E2E_SHOTS}/DispositiviTel-390x844.png` });
    await page.setViewportSize({ width: 375, height: 812 });
    await expectNoHorizontalOverflow(page, '/desk/devices 375x812');
    await page.screenshot({ path: `${process.env.HUB_E2E_SHOTS}/DispositiviTel-375x812.png` });
    await page.setViewportSize(PHONE);
  }

  // The desk keeps its full layout.
  await page.setViewportSize(DESKTOP);
  await expect(page.getByRole('region', { name: 'Collega un telefono' })).toBeVisible();
});

test('Dispositivi on the phone hides the agent panel without tokens and removes a device only after holding Revoca', async ({
  page,
  pc,
  phone,
}) => {
  const token = await pairDevice(pc, 'Telefono da revocare');
  const health = () => phone.get('/trpc/health', { headers: { authorization: `Bearer ${token}` } });
  try {
    await answerQueries(page, { 'agents.list': [] });
    await page.goto('/desk/devices');
    const access = page.getByRole('region', { name: 'Chi ha accesso' });
    await expect(access.getByText('Telefono da revocare', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Agent da un altro PC' })).toHaveCount(0);

    const revoke = access.getByRole('button', { name: 'Tieni premuto per revocare Telefono da revocare' });
    await page.clock.install();
    await revoke.click();
    await revoke.hover();
    await page.mouse.down();
    await page.clock.runFor(500);
    await page.mouse.up();
    await page.clock.runFor(1000);
    await expect(access.getByText('Telefono da revocare', { exact: true })).toBeVisible();
    expect((await health()).status()).toBe(200);

    await page.mouse.down();
    await page.clock.runFor(900);
    await page.mouse.up();
    await expect(access.getByText('Telefono da revocare', { exact: true })).toHaveCount(0);
    expect((await health()).status()).toBe(401);
  } finally {
    await revokeDevices(pc, 'Telefono da revocare');
  }
});

test('Dispositivi on the phone shows an error and retry when devices cannot be read', async ({ page }) => {
  let broken = true;
  await page.route(/\/trpc\/[^?]*devices\.list/, async (route) => {
    if (!broken) return route.continue();
    const names = decodeURIComponent(new URL(route.request().url()).pathname.replace('/trpc/', '')).split(',');
    const error = {
      error: { message: 'down', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } },
    };
    const response = await route.fetch();
    const body: unknown[] = await response.json();
    return route.fulfill({
      status: 207,
      json: body.map((reply, i) => (names[i] === 'devices.list' ? error : reply)),
    });
  });
  await page.goto('/desk/devices');
  const alert = page.getByRole('alert');
  await expect(alert.getByText('Impossibile leggere i dispositivi. Riprova.')).toBeVisible({ timeout: 15_000 });
  broken = false;
  await alert.getByRole('button', { name: 'Riprova' }).click();
  await expect(page.getByRole('region', { name: 'Chi ha accesso' })).toBeVisible();
});

test('phone Oggi adds a Domani card from 19:00, without a reload and without repeating a row', async ({ page, pc }) => {
  await clean(pc);
  await page.setViewportSize({ width: 375, height: 812 });
  const json = { 'content-type': 'application/json' };
  const add = (title: string, day: string) =>
    pc.post('/trpc/calendar.add', { data: { title, day, start: '09:00' }, headers: json });
  await add('Visita di domani', '2026-11-05');
  await add('Corso di venerdì', '2026-11-06');
  await pc.post('/trpc/notes.add', { data: { text: 'Porta i documenti', forDay: '2026-11-05' }, headers: json });

  await page.clock.setFixedTime(new Date('2026-11-04T18:59:00+01:00'));
  await page.goto('/desk');
  const card = page.locator('section', { has: page.getByRole('heading', { name: 'Domani, giovedì 5 novembre' }) });
  const upcoming = page.locator('section', { has: page.getByRole('heading', { name: 'Prossimi giorni' }) });
  await expect(upcoming.getByText('Visita di domani')).toBeVisible();
  await expect(card).toHaveCount(0);

  await page.clock.setFixedTime(new Date('2026-11-04T19:00:00+01:00'));
  await expect(card).toBeVisible();
  for (const text of ['Visita di domani', 'Porta i documenti']) {
    await expect(card.getByText(text)).toBeVisible();
    await expect(page.getByText(text)).toHaveCount(1);
  }
  await expect(upcoming.getByText('Corso di venerdì')).toHaveCount(1);
  await expect(card.getByText('Corso di venerdì')).toHaveCount(0);
  await shot(page, 'evening-full');

  await clean(pc);
  await page.reload();
  await expect(card.getByText('Niente in programma', { exact: true })).toBeVisible();
  await shot(page, 'evening-empty');
});

for (const path of ['/desk', '/desk/system', '/desk/devices']) {
  test(`nothing shows between the pill and the bottom edge while ${path} scrolls`, async ({ page }) => {
    await page.goto(path);
    const pill = page.locator('nav[aria-label="Zone"]');
    await expect(pill).toBeVisible();
    // A long page whatever its data: text at every height, so some of it always lies under the pill.
    await page
      .locator('.overflow-y-auto.pb-phone-clear')
      .first()
      .evaluate((element) => {
        const filler = document.createElement('div');
        filler.dataset.filler = '';
        filler.style.cssText = 'flex-shrink: 0; line-height: 1; overflow-wrap: anywhere';
        filler.textContent = 'M'.repeat(6000);
        element.prepend(filler);
        element.scrollTop = 200;
      });
    await shot(page, `under-pill-${path.split('/').at(-1)}`);
    const box = await pill.boundingBox();
    const y = Math.ceil((box?.y ?? 0) + (box?.height ?? 0)) + 1;
    const clip = { x: 0, y, width: PHONE.width, height: PHONE.height - y };
    const scrolled = await page.screenshot({ clip, animations: 'disabled' });
    // The pill's own shadow stays in both pictures.
    await page.locator('[data-filler]').evaluate((element) => element.style.setProperty('visibility', 'hidden'));
    const empty = await page.screenshot({ clip, animations: 'disabled' });
    expect(scrolled.equals(empty)).toBe(true);
  });
}

const SMALL = { width: 375, height: 812 };

/** True when nothing of the element's text is cut: no ellipsis, nothing hidden past its box. */
const uncut = (element: Element) => element.scrollWidth <= element.clientWidth + 1;

test('Job on the phone shows the list, then one job with its whole log, then the list again', async ({ page, pc }) => {
  await page.setViewportSize(SMALL);
  await pc.post(`${SERVER_URL}/__fake/jobs`, { data: { clear: true } });
  const started = await pc.post(`${SERVER_URL}/__fake/jobs`, { data: { action: 'audio.cycleOutput' } });
  const { jobId } = await started.json();
  try {
    await page.goto('/desk/system?tab=jobs');
    const list = page.getByRole('region', { name: 'Job', exact: true });
    const name = list.getByText('Cambia uscita audio');
    await expect(name).toBeVisible();
    await shot(page, 'jobs-list');
    expect((await list.boundingBox())!.width).toBeGreaterThan(320);
    expect(await name.evaluate(uncut)).toBe(true);
    await expect(page.getByRole('region', { name: 'Output' })).toHaveCount(0);

    await name.click();
    const log = page.getByRole('region', { name: 'Output', exact: true }).last();
    await expect(log.getByText('Riga 3')).toBeVisible();
    await shot(page, 'jobs-detail');
    await expect(list).toHaveCount(0);
    await expect(page.getByRole('tab', { name: 'Programmati' })).toBeHidden();
    expect((await log.boundingBox())!.width).toBeGreaterThan(320);
    await expect(log.getByText('Riga 3')).toHaveCSS('white-space', 'normal');
    expect(await log.getByRole('group', { name: 'Livelli' }).evaluate(uncut)).toBe(true);
    await expectNoHorizontalOverflow(page, 'job detail');

    await page.getByRole('button', { name: 'Indietro' }).click();
    await expect(list).toBeVisible();
  } finally {
    await pc.post('/trpc/jobs.cancel', {
      data: { jobId, confirmed: true },
      headers: { 'content-type': 'application/json' },
    });
    await pc.post(`${SERVER_URL}/__fake/jobs`, { data: { clear: true } });
  }
});

test('on the phone the content starts at the same distance from the tabs, whoever scrolls', async ({ page }) => {
  const gap = async (tab: string) => {
    await page.goto(`/desk/system?tab=${tab}`);
    const tabs = page.getByRole('tablist').first();
    const list = await tabs.boundingBox();
    const panel = page.getByRole('tabpanel');
    await expect(panel).toBeVisible();
    const top = await panel.evaluate((node) => {
      const text = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
      for (let item = text.nextNode(); item; item = text.nextNode())
        if (item instanceof HTMLElement && item.matches('section, h3, ul, [data-slot=panel]') && item.offsetHeight > 0)
          return item.getBoundingClientRect().top;
      return 0;
    });
    return Math.round(top - ((list?.y ?? 0) + (list?.height ?? 0)));
  };
  const own = await gap('system');
  expect(own).toBeGreaterThan(8);
  expect(await gap('schedules')).toBe(own);
});

test('Programmati on the phone: list, one schedule, and a new one in a drawer that keeps what was typed', async ({
  page,
  pc,
}) => {
  await page.setViewportSize(SMALL);
  await pc.post(`${SERVER_URL}/__fake/schedules`, { data: { seedBoard: true, nowMs: TEST_NOW.getTime() } });
  await page.clock.setFixedTime(TEST_NOW);
  try {
    await page.goto('/desk/system?tab=schedules');
    const list = page.getByRole('region', { name: 'Programmati' });
    const row = list.getByRole('button', { name: /Raccogli offerte/ });
    await expect(row).toBeVisible();
    await shot(page, 'schedules-list');
    // The section is the page's scroller: its bar is on the screen edge.
    await expect(list).toHaveCSS('overflow-y', 'auto');
    const { x, width } = (await list.boundingBox())!;
    expect([x, width]).toEqual([0, SMALL.width]);
    expect(await row.getByText('Raccogli offerte').evaluate(uncut)).toBe(true);
    await expectNoHorizontalOverflow(page, 'schedules list');

    await row.click();
    const editor = page.getByRole('region', { name: 'Modifica programmato' });
    await expect(editor.getByRole('button', { name: 'Salva' })).toBeVisible();
    await shot(page, 'schedules-detail');
    await expect(list).toHaveCount(0);
    expect((await editor.boundingBox())!.width).toBeGreaterThan(320);
    await page.getByRole('button', { name: 'Indietro' }).click();
    await expect(list).toBeVisible();

    await list.getByRole('button', { name: 'Aggiungi' }).click();
    const drawer = page.getByRole('dialog', { name: 'Nuovo programmato' });
    await expect(drawer).toBeVisible();
    await shot(page, 'schedules-new');
    await drawer.getByRole('button', { name: 'Ogni giorno' }).click();
    await drawer.getByRole('textbox', { name: 'Ora', exact: true }).fill('05:40');
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await list.getByRole('button', { name: 'Aggiungi' }).click();
    await expect(drawer.getByRole('textbox', { name: 'Ora', exact: true })).toHaveValue('05:40');
    await drawer.getByRole('button', { name: 'Crea' }).click();
    await expect(drawer).toHaveCount(0);
    await expect(editor.getByRole('textbox', { name: 'Ora', exact: true })).toHaveValue('05:40');
    await page.getByRole('button', { name: 'Indietro' }).click();
    await expect(list.getByRole('heading', { name: '5 programmati' })).toBeVisible();
    await list.getByRole('button', { name: 'Aggiungi' }).click();
    await expect(drawer.getByRole('button', { name: 'Ogni tot minuti' })).toHaveAttribute('aria-pressed', 'true');
  } finally {
    await pc.post(`${SERVER_URL}/__fake/schedules`, { data: { clear: true, nowMs: null } });
  }
});

for (const path of ['/desk/nope', '/desk/nope/deeper']) {
  test(`${path} says Pagina non trovata inside the desk, with a way back to Home`, async ({ page }) => {
    await page.setViewportSize(SMALL);
    const errors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.goto(path);
    await expect(page.getByText('Pagina non trovata')).toBeVisible();
    await shot(page, `not-found-${path.split('/').length}`);
    await expect(page.getByRole('heading', { name: 'Pagina non trovata' })).toBeVisible();
    await expect(page.locator('nav[aria-label="Zone"]')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-theme', /.+/);
    expect(errors).toEqual([]);
    await page.setViewportSize({ width: 3840, height: 2160 });
    await shot(page, `not-found-desk-${path.split('/').length}`);
    await page.setViewportSize(SMALL);
    await page.getByRole('button', { name: 'Vai alla Home' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Home' })).toBeVisible();
  });
}

test('a long page name in the phone navigation wraps instead of being cut', async ({ page }) => {
  await page.setViewportSize(SMALL);
  await page.goto('/desk');
  await page.locator('nav[aria-label="Zone"]').getByRole('button', { name: 'Cambia pagina: Home' }).click();
  const label = page.getByRole('dialog', { name: 'Pagine' }).getByText('Impostazioni', { exact: true });
  // The long name is a private module's: borrow a public tile for it.
  await label.evaluate((element) => (element.textContent = 'Ricerca lavoro'));
  const borrowed = page.getByRole('dialog', { name: 'Pagine' }).getByText('Ricerca lavoro', { exact: true });
  await shot(page, 'nav-long-name');
  await expect(borrowed).toHaveCSS('white-space', 'normal');
  expect(await borrowed.evaluate(uncut)).toBe(true);
});

test('the day under Oggi capitalizes its first letter only', async ({ page }) => {
  await page.setViewportSize(SMALL);
  await page.clock.setFixedTime(TEST_NOW);
  await page.goto('/desk');
  const day = page.getByText('Mercoledì 4 novembre', { exact: true });
  await expect(day).toBeVisible();
  await shot(page, 'today-title');
  // Not CSS `capitalize`, which wrote "4 Novembre".
  await expect(day).toHaveCSS('text-transform', 'none');
});

test('notifications on the phone speak of paired devices', async ({ page }) => {
  await page.setViewportSize(SMALL);
  await answerQueries(page, { 'push.status': { device: false, subscribed: false } });
  await page.goto('/desk/settings/core');
  await expect(page.getByText(/Notifiche push attive solo/)).toBeVisible();
  await shot(page, 'push-paired');
  await expect(page.getByText('Notifiche push attive solo dai dispositivi abbinati.')).toBeVisible();
});

test('the audio output name is whole on the Oggi widget at 1440', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/desk');
  const widget = page.locator('section', { has: page.getByRole('heading', { name: 'Uscita audio' }) });
  const speakers = widget.getByRole('button', { name: 'Casse' });
  const wasSpeakers = (await speakers.getAttribute('aria-pressed')) === 'true';
  await widget.getByRole('button', { name: 'Cuffie' }).click();
  const current = widget.locator('p', { hasText: 'Cuffie' });
  try {
    await expect(current).toBeVisible();
    await shot(page, 'audio-widget-1440');
    expect(await current.evaluate(uncut)).toBe(true);
    await page.setViewportSize({ width: 1920, height: 1400 });
    await shot(page, 'audio-widget-1920');
    await page.setViewportSize({ width: 3840, height: 2160 });
    await shot(page, 'audio-widget-4k');
  } finally {
    if (wasSpeakers) await speakers.click();
  }
});

test('a tab bar too wide for the phone brings the active tab into view, without scrolling the page', async ({
  page,
}) => {
  await page.setViewportSize({ width: 240, height: 812 });
  await page.goto('/desk/system?tab=schedules');
  const tab = page.getByRole('tab', { selected: true });
  await expect(tab).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await page.getByRole('tab').first().press('Home');
  await expect(tab).toBeInViewport({ ratio: 1 });
  await tab.press('End');
  await expect(tab).toBeInViewport({ ratio: 1 });
});

test('phone rows say under the title only what the left column does not, and a day once', async ({ page, pc }) => {
  await clean(pc);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.clock.setFixedTime(new Date('2026-11-04T09:00:00+01:00'));
  const json = { 'content-type': 'application/json' };
  const add = (title: string, day: string, start: string, end: string) =>
    pc.post('/trpc/calendar.add', { data: { title, day, start, end }, headers: json });
  await add('Visita di oggi', '2026-11-04', '09:30', '10:30');
  await add('Primo di domani', '2026-11-05', '11:00', '12:00');
  await add('Secondo di domani', '2026-11-05', '15:00', '16:00');

  await page.goto('/desk');
  const today = page.locator('section', { has: page.getByRole('heading', { name: 'In programma' }) });
  await expect(today.getByRole('button', { name: '09:30 Visita di oggi fino alle 10:30' })).toBeVisible();
  const upcoming = page.locator('section', { has: page.getByRole('heading', { name: 'Prossimi giorni' }) });
  const first = upcoming.getByRole('button', { name: 'gio Primo di domani 11:00 - 12:00' });
  const second = upcoming.getByRole('button', { name: 'gio Secondo di domani 15:00 - 16:00' });
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  await expect(second.getByText('gio')).toHaveClass('sr-only');
  await expect(first.getByText('gio')).not.toHaveClass('sr-only');
  const [a, b] = await Promise.all([
    first.getByText('Primo di domani').boundingBox(),
    second.getByText('Secondo di domani').boundingBox(),
  ]);
  expect(b?.x).toBe(a?.x);
  await shot(page, 'phone-rows');

  await page.goto('/desk/calendar');
  await expect(page.getByRole('button', { name: '09:30 Visita di oggi fino alle 10:30' })).toBeVisible();
  await shot(page, 'phone-calendar-rows');
  await clean(pc);
});

test('a phone page with tabs has its name above them, once', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  for (const [path, name] of [
    ['/desk/system', 'Sistema'],
    ['/desk/devices', 'Dispositivi'],
  ] as const) {
    await page.goto(path);
    const title = page.getByRole('heading', { level: 1 });
    await expect(title).toHaveText(name);
    await expect(title).toBeVisible();
  }
  await page.goto('/desk/system');
  const title = await page.getByRole('heading', { level: 1 }).boundingBox();
  const tabs = await page.getByRole('tablist').first().boundingBox();
  expect((title?.y ?? 0) + (title?.height ?? 0)).toBeLessThanOrEqual(tabs?.y ?? 0);
  await shot(page, 'phone-system-title');
});

test('the desk page fades out under the dock and is whole at the end of the scroll', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/desk/system');
  const scroller = page.locator('[data-page-scroller]').first();
  await expect(scroller).toHaveCSS('mask-image', /linear-gradient/);
  await shot(page, 'desk-system-fade');
});

test('on the phone every page scrolls with its bar on the screen edge, not over the cards', async ({ page, pc }) => {
  await page.setViewportSize(SMALL);
  await pc.post(`${SERVER_URL}/__fake/jobs`, { data: { clear: true } });
  await pc.post(`${SERVER_URL}/__fake/jobs`, { data: { action: 'audio.cycleOutput' } });
  try {
    for (const path of [
      '/desk',
      '/desk/devices',
      '/desk/settings',
      '/desk/system',
      '/desk/system?tab=jobs',
      '/desk/assistant?tab=chat',
      '/desk/assistant?tab=inbox',
    ]) {
      await page.goto(path);
      const scroller = page.locator('[data-page-surface] .overflow-y-auto').first();
      // Polled: the content that replaces a skeleton replaces its scroller too.
      await expect
        .poll(async () => {
          const box = await scroller.boundingBox();
          return box && [box.x, box.width];
        }, path)
        .toEqual([0, SMALL.width]);
      await expectNoHorizontalOverflow(page, path);
    }
  } finally {
    await pc.post(`${SERVER_URL}/__fake/jobs`, { data: { clear: true } });
  }
});
