import { buildServer } from '../../server/src/server.ts';
import { emptyConfig } from '../../server/src/core/config.ts';
import { createFakeDesktop } from '../../server/src/testing/fake-desktop.ts';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { dockOf, settled } from './dock.ts';
import { SERVER_URL } from './hosts.ts';
import { contrastRatio } from './contrast.ts';
import { themeSettled } from './themes.ts';

process.env.NODE_ENV = 'test';

const examples = process.env.HUB_EXAMPLE_MODULES === '1';

test('the dock button expands the dock, shows Ctrl K beside it and Escape returns focus to it', async ({ page }) => {
  await page.goto('/desk/media');
  const rail = page.getByRole('navigation', { name: 'Zone' });
  const dock = dockOf(page);
  const trigger = dock.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' });
  await expect(rail.getByRole('button')).toHaveCount(0);
  await expect(trigger).toHaveAttribute('aria-keyshortcuts', 'Control+k Meta+k');
  await trigger.click();
  await expect(page.getByRole('dialog', { name: 'Comandi' })).toHaveCount(0);
  const field = dock.getByRole('combobox', { name: 'Chiedi o esegui' });
  await expect(field).toBeVisible();
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(field).not.toBeVisible();
  await expect(trigger).toBeFocused();
});

test('query tools stay out of the command palette', async ({ page, pc }) => {
  const registry = (await (await pc.get('/trpc/registry.list')).json()).result.data;
  expect(
    registry.some((item: { path: string; kind: string }) => item.path === 'jobs.output' && item.kind === 'query'),
  ).toBe(true);
  await page.goto('/desk');
  const dock = dockOf(page);
  await dock.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' }).click();
  await dock.getByRole('combobox', { name: 'Chiedi o esegui' }).fill('Leggi output job');
  await expect(dock.getByRole('status')).toContainText('Nessun risultato');
  await expect(dock.getByRole('option', { name: /Leggi output job/ })).toHaveCount(0);
});

test('Ctrl+K searches the registry, arrows and Enter run an action and Escape restores focus', async ({ page, pc }) => {
  await page.goto('/desk');
  await expect(page.getByRole('button', { name: 'Modifica', exact: true })).toBeVisible();
  const origin = page.getByRole('button', { name: 'Modifica', exact: true });
  await origin.focus();
  await page.keyboard.press('Control+k');
  const palette = dockOf(page);
  const search = palette.getByRole('combobox', { name: 'Chiedi o esegui' });
  await expect(search).toBeVisible();
  await expect(search).toBeFocused();
  await search.fill('a');
  await expect(palette.getByRole('option', { name: /Avvia Pomodoro/ })).toBeVisible();
  const total = await palette.getByRole('option').count();
  const initial = await palette.getByRole('option', { selected: true }).getAttribute('id');
  await expect(search).toHaveAttribute('aria-activedescendant', initial ?? '');
  await search.fill('trcc');
  await expect.poll(() => palette.getByRole('option').count()).toBeLessThan(total);
  await expect(palette.getByRole('option', { name: /Traccia successiva/ })).toBeVisible();
  await expect(palette.getByRole('option', { name: /Traccia precedente/ })).toBeVisible();
  await expect(palette.locator('svg[data-icon="magnifying-glass"]')).toBeVisible();
  const active = await palette.getByRole('option', { selected: true }).getAttribute('id');
  await expect(search).toHaveAttribute('aria-activedescendant', active ?? '');
  await page.keyboard.press('ArrowDown');
  await expect(search).not.toHaveAttribute('aria-activedescendant', active ?? '');
  await page.keyboard.press('ArrowUp');
  await expect(search).toHaveAttribute('aria-activedescendant', active ?? '');
  await search.fill('a');
  await expect(palette.getByRole('option')).toHaveCount(total);
  const cleared = await palette.getByRole('option', { selected: true }).getAttribute('id');
  await expect(search).toHaveAttribute('aria-activedescendant', cleared ?? '');
  await search.fill('Toggle play/pause');
  await page.keyboard.press('Enter');
  await expect.poll(async () => await (await pc.get('/trpc/media.state')).text()).toContain('Paused');
  await expect(search).not.toBeVisible();
  await expect(origin).toBeFocused();
  await page.keyboard.press('Control+k');
  await search.fill('pausa');
  await expect(palette.getByRole('group', { name: 'Azioni' }).getByRole('option').first()).toContainText(
    'Riproduci o metti in pausa',
  );
  await search.fill('nessuna-corrispondenza');
  await expect(palette.getByRole('status')).toContainText('Nessun risultato');
  await expect(search).not.toHaveAttribute('aria-activedescendant');
  await page.keyboard.press('Escape');
  await expect(search).not.toBeVisible();
});

test('schema forms reject empty input, submit valid values and show generic failures', async ({ page, pc }) => {
  await page.goto('/desk');
  await expect(page.getByRole('button', { name: 'Modifica', exact: true })).toBeVisible();
  await page.keyboard.press('Control+k');
  const palette = dockOf(page);
  const search = palette.getByRole('combobox', { name: 'Chiedi o esegui' });
  await search.fill('Seleziona uscita audio');
  await expect(palette.getByRole('option', { name: /Seleziona uscita audio/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await palette.getByRole('button', { name: 'Esegui', exact: true }).click();
  expect(
    await palette.getByLabel('label', { exact: true }).evaluate((input: HTMLInputElement) => input.validity.valid),
  ).toBe(false);
  await palette.getByLabel('label', { exact: true }).fill('Casse');
  await palette.getByRole('button', { name: 'Esegui', exact: true }).click();
  await expect(palette.getByRole('status')).toHaveText('Fatto');
  await expect
    .poll(async () => await (await pc.get('/trpc/audio.state')).text())
    .toContain('"current":{"label":"Casse"}');
  await palette.getByLabel('label', { exact: true }).fill('Inesistente');
  await palette.getByRole('button', { name: 'Esegui', exact: true }).click();
  await expect(palette.getByRole('status')).toHaveText('Azione non riuscita. Riprova.');
  await expect(palette).not.toContainText('No configured output');
  // The field was disabled while the request ran, so focus is on the page: Escape still goes back, then closes.
  await page.keyboard.press('Escape');
  await expect(palette.getByRole('option', { name: /Seleziona uscita audio/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(search).not.toBeVisible();
});

test('danger needs a hold', async ({ page }) => {
  await page.goto('/desk');
  await expect(page.getByRole('button', { name: 'Modifica', exact: true })).toBeVisible();
  await page.keyboard.press('Control+k');
  const palette = dockOf(page);
  const field = palette.getByRole('combobox', { name: 'Chiedi o esegui' });
  await field.fill('Spegni PC');
  await expect(palette.getByRole('option', { name: /Spegni PC/ })).toBeVisible();
  await page.keyboard.press('Enter');
  const hold = palette.getByRole('button', { name: 'Tieni premuto per Spegni PC' });
  const calls: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('system.powerOff')) calls.push(request.postData() ?? '');
  });
  await expect(hold).toBeVisible();
  await page.clock.install();
  await hold.click();
  await page.clock.runFor(1000);
  expect(calls).toEqual([]);
  await hold.hover();
  await page.mouse.down();
  await page.clock.runFor(900);
  await page.mouse.up();
  await expect(hold).toContainText('Fatto');
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain('"confirmed":true');
  // Escape leaves the page first (the list is back, the search editable), a second one closes.
  await page.keyboard.press('Escape');
  await expect(palette.getByRole('option', { name: /Spegni PC/ })).toBeVisible();
  await expect(field).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(field).not.toBeVisible();
});

// Step 64 reverses step 24 on purpose: an action whose schema the palette cannot draw has no way to run from there, so it is not listed.
test('an action with an unsupported schema is not listed, and no row says it cannot run', async ({ page }) => {
  await page.goto('/desk');
  await expect(page.getByRole('button', { name: 'Modifica', exact: true })).toBeVisible();
  await page.keyboard.press('Control+k');
  const palette = dockOf(page);
  const field = palette.getByRole('combobox', { name: 'Chiedi o esegui' });
  await field.fill('Pomodoro');
  await expect(palette.getByRole('option', { name: /Avvia Pomodoro/ })).toBeVisible();
  await expect(palette.getByRole('option', { name: /Salva disposizione widget/ })).toHaveCount(0);
  await expect(palette.getByText('Dati non supportati')).toHaveCount(0);
  await field.fill('Salva disposizione widget');
  await expect(palette.getByRole('status')).toContainText('Nessun risultato');
  await expect(palette.getByRole('option', { name: /Salva disposizione widget/ })).toHaveCount(0);
});

test('a schema enum offers the registered workspace values and submits one valid value', async ({ page }) => {
  await page.goto('/desk');
  await expect(page.getByRole('button', { name: 'Modifica', exact: true })).toBeVisible();
  await page.keyboard.press('Control+k');
  const palette = dockOf(page);
  await palette.getByRole('combobox', { name: 'Chiedi o esegui' }).fill('Apri spazio di lavoro');
  await expect(palette.getByRole('option', { name: /Apri spazio di lavoro/ })).toBeVisible();
  await page.keyboard.press('Enter');
  // A required choice left empty does not run the action.
  let ran = false;
  page.on('request', (request) => {
    if (request.url().includes('system.toggleWorkspace')) ran = true;
  });
  await palette.getByRole('button', { name: 'Esegui', exact: true }).click();
  await expect(palette.getByText('Scelta obbligatoria')).toBeVisible();
  expect(ran).toBe(false);
  await palette.getByRole('button', { name: 'name: Scegli un valore', exact: true }).click();
  const names = page.getByRole('listbox', { name: 'name' });
  await expect(names.getByRole('option')).toHaveText(['communication', 'music', 'hub']);
  await names.getByRole('option', { name: 'music' }).click();
  await expect(palette.getByRole('button', { name: 'name: music', exact: true })).toBeVisible();
  const sent = page.waitForRequest((request) => request.url().includes('system.toggleWorkspace'));
  await palette.getByRole('button', { name: 'Esegui', exact: true }).click();
  expect((await sent).postData()).toContain('"name":"music"');
  await expect(palette.getByRole('status')).toHaveText('Fatto');
});

const pill = (page: Page) => page.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' });

test('the trigger sits in the dock on every desk zone and expands the dock with the field centred', async ({
  page,
}) => {
  const view = page.viewportSize();
  if (!view) throw new Error('no viewport');
  for (const path of ['/desk', '/desk', '/desk/settings']) {
    await page.goto(path);
    const box = await pill(page).boundingBox();
    const rail = await page.locator('[data-desk-dock] > div').boundingBox();
    if (!box || !rail) throw new Error('missing box');
    expect(box.x).toBeGreaterThanOrEqual(rail.x);
    expect(box.x + box.width).toBeLessThanOrEqual(rail.x + rail.width);
    await pill(page).click();
    const field = dockOf(page).getByRole('combobox', { name: 'Chiedi o esegui' });
    await expect(field).toBeVisible();
    await expect
      .poll(async () => {
        const dockBox = await dockOf(page).locator('> div').first().boundingBox();
        return dockBox ? Math.abs(dockBox.x + dockBox.width / 2 - view.width / 2) : Infinity;
      })
      .toBeLessThan(view.width * 0.15);
    await page.keyboard.press('Escape');
  }
});

for (const size of [
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
])
  for (const theme of ['ink', 'paper']) {
    test(`the trigger icon is readable and the open palette fits the screen: ${theme} at ${size.width}`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await page.addInitScript((id) => localStorage.setItem('hub.theme', id), theme);
      await page.goto('/desk');
      await expect(pill(page)).toBeVisible();
      await themeSettled(page);
      expect(await contrastRatio(pill(page))).toBeGreaterThanOrEqual(4.5);
      await pill(page).click();
      const dock = dockOf(page);
      const field = dock.getByRole('combobox', { name: 'Chiedi o esegui' });
      await expect(field).toBeFocused();
      await field.fill('a');
      await expect(dock.getByRole('option', { name: /Avvia Pomodoro/ })).toBeVisible();
      await expect
        .poll(async () => {
          const box = await field.boundingBox();
          return box ? box.width : 0;
        })
        .toBeGreaterThan(size.width * 0.1);
      // The list scrolls inside the panel, so the field and the first row stand for "not clipped".
      const first = dock.getByRole('group', { name: 'Vai a' }).getByRole('option').first();
      await expect
        .poll(async () => {
          const box = await first.boundingBox();
          return box ? box.y + box.height : Infinity;
        })
        .toBeLessThanOrEqual(size.height);
      for (const box of [await field.boundingBox(), await first.boundingBox()]) {
        if (!box) throw new Error('missing box');
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(size.width);
        expect(box.y + box.height).toBeLessThanOrEqual(size.height);
      }
      expect(await contrastRatio(first)).toBeGreaterThanOrEqual(4.5);
    });
  }

test('the pill and Ctrl+K expand the dock, Escape folds it and focus returns to the pill', async ({ page }) => {
  await page.goto('/desk');
  const dock = dockOf(page);
  const field = dock.getByRole('combobox', { name: 'Chiedi o esegui' });
  await expect(pill(page)).toBeVisible();
  await pill(page).click();
  await expect(field).toBeVisible();
  await expect(field).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(field).not.toBeVisible();
  await expect(pill(page)).toBeFocused();
  await pill(page).focus();
  await page.keyboard.press('Control+k');
  await expect(field).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(field).not.toBeVisible();
  await expect(pill(page)).toBeFocused();
});

test('a click inside the expanded dock keeps it open', async ({ page }) => {
  await page.goto('/desk');
  const dock = dockOf(page);
  const field = dock.getByRole('combobox', { name: 'Chiedi o esegui' });
  await pill(page).click();
  await expect(field).toBeVisible();
  await field.click();
  await expect(field).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(field).not.toBeVisible();
});

test('with reduced motion the expanded dock runs no animations', async ({ page }) => {
  await page.goto('/desk');
  await pill(page).click();
  const dock = dockOf(page);
  const field = dock.getByRole('combobox', { name: 'Chiedi o esegui' });
  await expect(field).toBeFocused();
  await field.fill('Seleziona uscita audio');
  await expect(dock.getByRole('option', { name: /Seleziona uscita audio/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(dock.getByLabel('label', { exact: true })).toBeVisible();
  expect(await dock.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);
});

test('a loading registry and a failing one are announced in the list', async ({ page }) => {
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The registry is asked in a batch with other queries, so match it anywhere in the path.
  await page.route('**/trpc/*registry.list*', async (route) => {
    await held;
    await route.fulfill({
      status: 500,
      json: [{ error: { message: 'boom', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR' } } }],
    });
  });
  try {
    await page.goto('/desk');
    await expect(pill(page)).toBeVisible();
    await page.keyboard.press('Control+k');
    const palette = dockOf(page);
    await palette.getByRole('combobox', { name: 'Chiedi o esegui' }).fill('zzzz');
    await expect(palette.getByRole('status', { name: 'Caricamento azioni' })).toBeVisible();
    release?.();
    // The query retries with a back-off before it gives up.
    await expect(palette.getByRole('status')).toContainText('Azione non riuscita. Riprova.', { timeout: 20_000 });
    await expect(palette).not.toContainText('boom');
  } finally {
    release?.();
  }
});

test('the command palette holds its position while actions load', async ({ page }) => {
  await page.setViewportSize({ width: 3840, height: 2160 });
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/trpc/*registry.list*', async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/desk');
  await expect(pill(page)).toBeVisible();
  await page.keyboard.press('Control+k');
  const palette = dockOf(page);
  await palette.getByRole('combobox', { name: 'Chiedi o esegui' }).fill('zzzz');
  await expect(palette.getByRole('status', { name: 'Caricamento azioni' })).toBeVisible();
  const panel = palette.locator('> div').first();
  await settled(page);
  const before = await panel.boundingBox();
  release();
  await expect(palette.getByRole('status', { name: 'Caricamento azioni' })).toHaveCount(0);
  const after = await panel.boundingBox();
  if (!before || !after) throw new Error('Palette must remain laid out');
  expect(Math.abs(before.x - after.x)).toBeLessThanOrEqual(8);
  expect(Math.abs(before.y + before.height - (after.y + after.height))).toBeLessThanOrEqual(8);
  expect(Math.abs(before.width - after.width)).toBeLessThanOrEqual(8);
});

test('a failing action shows the generic error and keeps the palette open', async ({ page }) => {
  await page.route('**/trpc/media.next*', (route) =>
    route.fulfill({
      status: 500,
      json: [{ error: { message: 'secret detail', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR' } } }],
    }),
  );
  await page.goto('/desk');
  await expect(pill(page)).toBeVisible();
  await page.keyboard.press('Control+k');
  const palette = dockOf(page);
  const field = palette.getByRole('combobox', { name: 'Chiedi o esegui' });
  await field.fill('Traccia successiva');
  await expect(palette.getByRole('option', { name: /Traccia successiva/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(palette.getByText('Azione non riuscita. Riprova.')).toBeVisible();
  await expect(palette).not.toContainText('secret detail');
  await expect(field).toBeVisible();
});

test('Backspace on an empty search leaves an action form for the list', async ({ page }) => {
  await page.goto('/desk');
  await expect(pill(page)).toBeVisible();
  await page.keyboard.press('Control+k');
  const palette = dockOf(page);
  const field = palette.getByRole('combobox', { name: 'Chiedi o esegui' });
  await field.fill('Seleziona uscita audio');
  await expect(palette.getByRole('option', { name: /Seleziona uscita audio/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(palette.getByLabel('label', { exact: true })).toBeFocused();
  await field.focus();
  await page.keyboard.press('Backspace');
  await expect(palette.getByLabel('label', { exact: true })).toHaveCount(0);
  await expect(palette.getByRole('option', { name: /Seleziona uscita audio/ })).toBeVisible();
});

test('Vai a lists the rail zones above the actions and navigates', { tag: '@example' }, async ({ page }) => {
  await page.goto('/desk');
  await expect(pill(page)).toBeVisible();
  // A full page load would drop this marker.
  await page.evaluate(() => Object.assign(window, { navigationMarker: true }));
  await page.keyboard.press('Control+k');
  const palette = dockOf(page);
  const field = palette.getByRole('combobox', { name: 'Chiedi o esegui' });
  await field.fill('a');
  const goto = palette.getByRole('group', { name: 'Vai a' });
  const names = ['Panoramica', 'Media', 'Sistema'];
  if (examples) names.push('Lavoro');
  names.push('Calendario', 'Impostazioni');
  await expect(goto.getByRole('option')).toHaveText(names);
  // The inline field lists nothing until typed and no letter matches every zone: "i" covers the ones "a" leaves out.
  await field.fill('i');
  const withI = ['Panoramica', 'Media', 'Sistema', 'Dispositivi', 'Calendario'];
  if (examples) withI.push('Esempio');
  withI.push('Impostazioni');
  // A prefix match ranks first, so this checks the set; "a" above checks the rail order.
  await expect
    .poll(async () => (await goto.getByRole('option').allTextContents()).toSorted())
    .toEqual(withI.toSorted());
  await field.fill('a');
  const firstAction = palette.getByRole('group', { name: 'Azioni' }).getByRole('option').first();
  await expect
    .poll(async () => {
      const first = await goto.getByRole('option').first().boundingBox();
      const action = await firstAction.boundingBox();
      return first !== null && action !== null && first.y < action.y;
    })
    .toBe(true);
  await field.fill('Impostazioni');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/desk\/settings\/appearance$/);
  await expect(field).not.toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Impostazioni' })).toBeVisible();
  expect(await page.evaluate(() => 'navigationMarker' in window)).toBe(true);
});

test('integer range and boolean forms run through registry discovery', async ({ page, pc }) => {
  let configured = false;
  page.on('request', (request) => {
    if (request.url().includes('pomodoro.configure')) configured = true;
  });
  try {
    await page.goto('/desk');
    await expect(page.getByRole('button', { name: 'Modifica', exact: true })).toBeVisible();
    await page.keyboard.press('Control+k');
    const palette = dockOf(page);
    await palette.getByRole('combobox', { name: 'Chiedi o esegui' }).fill('Configura Pomodoro');
    await expect(palette.getByRole('option', { name: /Configura Pomodoro/ })).toBeVisible();
    await page.keyboard.press('Enter');
    await palette.getByLabel('focusMinutes', { exact: true }).fill('0.1');
    await palette.getByLabel('shortBreakMinutes', { exact: true }).fill('0.05');
    await palette.getByLabel('longBreakMinutes', { exact: true }).fill('0.1');
    const longBreakEvery = palette.getByLabel('longBreakEvery', { exact: true });
    await longBreakEvery.fill('101');
    await palette.getByRole('button', { name: 'sound: Scegli un valore', exact: true }).click();
    await page.getByRole('listbox', { name: 'sound' }).getByRole('option', { name: 'No', exact: true }).click();
    await palette.getByRole('button', { name: 'Esegui', exact: true }).click();
    expect(configured).toBe(false);
    await longBreakEvery.fill('3');
    await palette.getByRole('button', { name: 'Esegui', exact: true }).click();
    await expect(palette.getByRole('status')).toHaveText('Fatto');
    await expect
      .poll(async () => {
        const state = (await (await pc.get('/trpc/pomodoro.state')).json()).result.data;
        return { longBreakEvery: state.settings.longBreakEvery, sound: state.settings.sound };
      })
      .toEqual({ longBreakEvery: 3, sound: false });
  } finally {
    await pc.post('/trpc/pomodoro.configure', {
      data: { focusMinutes: 0.1, shortBreakMinutes: 0.05, longBreakMinutes: 0.1, longBreakEvery: 4, sound: true },
    });
  }
});

// Step 64, P1 and the server cut: the example module's greetings, found by two characters.
test(
  'two characters find the example greetings under Saluti, one character finds none, and 5 matches show 3 rows',
  { tag: '@example' },
  async ({ page }) => {
    test.skip(!examples, 'the greetings are the example module');
    await page.goto('/desk');
    await expect(pill(page)).toBeVisible();
    await page.keyboard.press('Control+k');
    const palette = dockOf(page);
    const field = palette.getByRole('combobox', { name: 'Chiedi o esegui' });
    const saluti = palette.getByRole('group', { name: /Saluti/ });
    await expect(field).toBeFocused();
    await field.fill('b');
    // Past the 150 ms delay: no request is made for one character, so no group can appear.
    await page.waitForTimeout(400);
    await expect(saluti).toHaveCount(0);
    await field.fill('bu');
    await expect(saluti.getByRole('option')).toHaveCount(2);
    await expect(saluti).toContainText('2');
    await expect(saluti.getByRole('option').first()).toContainText('Buongiorno dal modulo');
    await field.fill('b');
    await expect(saluti).toHaveCount(0);
    // Five greetings start with "Ciao": three rows, the count says 5.
    await field.fill('ci');
    await expect(saluti.getByRole('option')).toHaveCount(3);
    await expect(saluti).toContainText('5');
    await expect(saluti.getByRole('button')).toHaveCount(0);
  },
);

/** Types a question in the bar and picks "Chiedi a Hub". */
async function askFromBar(page: Page, text: string) {
  await page.keyboard.press('Control+k');
  const dock = dockOf(page);
  const field = dock.getByRole('combobox', { name: 'Chiedi o esegui' });
  await field.fill(text);
  await dock.getByRole('option', { name: `Chiedi a Hub: «${text}»` }).click();
  await expect(field).toHaveCount(0);
}

const assistantPanel = (page: Page) => page.getByRole('complementary', { name: 'Assistente' });

test('assistant is absent when off and appears last for two words, then runs an audio action', async ({ page, pc }) => {
  await page.goto('/desk');
  const palette = dockOf(page);
  await palette.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' }).click();
  const field = palette.getByRole('combobox', { name: 'Chiedi o esegui' });
  await field.fill('metti le cuffie');
  await expect(palette.getByRole('option', { name: /Chiedi a Hub/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await page.reload();
    await pc.post('/trpc/audio.setOutput', { data: { label: 'Casse' } });
    // Opening the palette loads the model while the sentence is typed.
    const warm = page.waitForRequest((request) => request.url().includes('/trpc/assistant.warm'));
    await palette.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' }).click();
    await warm;
    await field.fill('cuffie');
    await expect(palette.getByRole('option', { name: /Chiedi a Hub/ })).toHaveCount(0);
    await field.fill('metti le cuffie');
    const option = palette.getByRole('option', { name: 'Chiedi a Hub: «metti le cuffie»' });
    await expect(option).toBeVisible();
    await expect(palette.getByRole('option').last()).toHaveText(/Chiedi a Hub/);
    await expect(palette.getByRole('group').last()).toHaveAccessibleName('Assistente');
    await page.keyboard.press('Enter');
    await expect(assistantPanel(page).getByRole('button', { name: 'Audio', exact: true })).toBeVisible();
    await expect
      .poll(async () => await (await pc.get('/trpc/audio.state')).text())
      .toContain('"current":{"label":"Cuffie"}');
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('265 S1: a question from the bar closes it, opens the panel and is sent once', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await page.goto('/desk');
    await expect(pill(page)).toBeVisible();
    await askFromBar(page, 'come funziona Hub?');
    const panel = assistantPanel(page);
    await expect(panel.getByText('Hub controlla il PC dalla scrivania o dal telefono.')).toBeVisible();
    await expect(panel.getByText('come funziona Hub?', { exact: true })).toHaveCount(1);
    const composer = panel.getByPlaceholder('Chiedi a Hub');
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue('');
    const history = await (await pc.get('/trpc/assistant.history')).json();
    expect(history.result.data).toHaveLength(1);

    // With the panel already open on Inbox the question brings the chat back, and the dock must not take the focus.
    await panel.getByRole('tab', { name: /Inbox/ }).click();
    await expect(composer).toHaveCount(0);
    await askFromBar(page, 'come funziona il seguito?');
    await expect(panel.getByText('Posso già preparare le bozze per le risposte.')).toBeVisible();
    await settled(page);
    await expect(composer).toBeFocused();

    // Same with the chat already in front.
    await askFromBar(page, 'risposta lenta');
    await expect(panel.getByText('Risposta arrivata in background.')).toBeVisible();
    await settled(page);
    await expect(composer).toBeFocused();
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('a chat that becomes ready late leaves the focus to the bar being typed in', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  // The chat takes the focus once the conversation is read: here that happens with the bar already open.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/trpc/*assistant.conversation*', async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/desk');
  await dockOf(page).getByRole('button', { name: 'Assistente', exact: true }).click();
  const composer = assistantPanel(page).getByPlaceholder('Chiedi a Hub');
  await expect(composer).toBeDisabled();
  await page.keyboard.press('Control+k');
  const field = dockOf(page).getByRole('combobox', { name: 'Chiedi o esegui' });
  await expect(field).toBeFocused();
  release();
  await expect(composer).toBeEnabled();
  await settled(page);
  await page.keyboard.type('audio');
  await expect(field).toHaveValue('audio');
  await expect(composer).toHaveValue('');
});

test('265 S2: while the chat is answering, the question waits in the composer and nothing is sent', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await page.goto('/desk');
    await expect(pill(page)).toBeVisible();
    const panel = assistantPanel(page);
    await askFromBar(page, 'come funziona il seguito?');
    await expect(panel.getByText('Posso già preparare le bozze per le risposte.')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Invia' })).toBeVisible();
    await askFromBar(page, 'risposta molto lenta');
    await expect(panel.getByRole('button', { name: 'Interrompi' })).toBeVisible();
    const reread = page.waitForResponse(
      async (response) =>
        response.url().includes('assistant.conversation') && (await response.text()).includes('"status":"running"'),
    );
    await askFromBar(page, 'come funziona Hub?');
    const composer = panel.getByPlaceholder('Chiedi a Hub');
    await expect(composer).toHaveValue('come funziona Hub?');
    await expect(panel.getByRole('button', { name: 'Interrompi' })).toBeVisible();
    // Opening the bar reads the conversation again, where the running turn is already saved: it must not show twice.
    await reread;
    await settled(page);
    // Counted once, with no retry: the double lasted until the answer came, and a retrying check would wait it out.
    expect(await panel.getByText('risposta molto lenta', { exact: true }).count()).toBe(1);
    await expect(panel.getByRole('button', { name: 'Interrompi' })).toBeVisible();
    // The running answer goes on, and its end does not send the waiting text.
    await expect(panel.getByText('Risposta arrivata in background.')).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByRole('button', { name: 'Invia' })).toBeVisible();
    await expect(composer).toHaveValue('come funziona Hub?');
    const history = await (await pc.get('/trpc/assistant.history')).json();
    expect(history.result.data).toHaveLength(2);
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('265 S3: a draft in the composer survives a question from the bar, sent or not', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await page.goto('/desk');
    await dockOf(page).getByRole('button', { name: 'Assistente', exact: true }).click();
    const panel = assistantPanel(page);
    const composer = panel.getByPlaceholder('Chiedi a Hub');
    await composer.fill('bozza a metà');
    await askFromBar(page, 'come funziona Hub?');
    await expect(panel.getByText('Hub controlla il PC dalla scrivania o dal telefono.')).toBeVisible();
    await expect(composer).toHaveValue('bozza a metà');

    await askFromBar(page, 'risposta molto lenta');
    await expect(panel.getByRole('button', { name: 'Interrompi' })).toBeVisible();
    await askFromBar(page, 'come funziona il seguito?');
    await expect(composer).toHaveValue('bozza a metà\ncome funziona il seguito?');
    await expect(panel.getByText('Risposta arrivata in background.')).toBeVisible({ timeout: 10_000 });
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('265 S4: on the Assistente page the question goes to that page, with no panel', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await page.goto('/desk/assistant?tab=inbox');
    await expect(page.getByRole('tab', { name: /Inbox/ })).toBeVisible();
    await askFromBar(page, 'come funziona Hub?');
    await expect(page.getByText('Hub controlla il PC dalla scrivania o dal telefono.')).toBeVisible();
    await expect(assistantPanel(page)).toHaveCount(0);
    await settled(page);
    await expect(page.getByPlaceholder('Chiedi a Hub')).toBeFocused();
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('265 S5: a registry action runs in the bar and opens no panel', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await page.goto('/desk');
    await expect(pill(page)).toBeVisible();
    await page.keyboard.press('Control+k');
    const dock = dockOf(page);
    await dock.getByRole('combobox', { name: 'Chiedi o esegui' }).fill('blocca');
    const done = page.waitForResponse((response) => response.url().includes('/trpc/system.lock'));
    await dock
      .getByRole('option', { name: /Blocca/ })
      .first()
      .click();
    expect((await done).ok()).toBe(true);
    await expect(assistantPanel(page)).toHaveCount(0);
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('a dangerous request from the bar waits for the hold inside the panel', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  try {
    await page.goto('/desk');
    await expect(pill(page)).toBeVisible();
    await askFromBar(page, 'spegni il pc');
    const panel = assistantPanel(page);
    await expect(panel.getByRole('button', { name: 'Tieni premuto per confermare' })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Richiesta di conferma' })).toHaveCount(0);
    const system = await (await pc.get(`${SERVER_URL}/__fake/system`)).json();
    expect(system.calls).not.toContain('systemctl poweroff');
    await panel.getByRole('button', { name: 'Annulla', exact: true }).click();
    await expect(panel.getByText('Annullato', { exact: true }).first()).toBeVisible();
  } finally {
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});

test('webcam is a non-route palette target with no registry or desktop action', async ({ page, pc }) => {
  const mutations: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/trpc/')) mutations.push(request.url());
  });
  await page.goto('/desk/media');
  const url = page.url();
  const before = (await (await pc.get(`${SERVER_URL}/__fake/system`)).json()).calls;
  const registry = (await (await pc.get('/trpc/registry.list')).json()).result.data;
  expect(registry.some((action: { path: string }) => action.path.includes('webcam'))).toBe(false);
  const dock = dockOf(page);
  const trigger = dock.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' });
  for (let attempt = 0; attempt < 2; attempt++) {
    await trigger.click();
    const field = dock.getByRole('combobox', { name: 'Chiedi o esegui' });
    await field.fill('webcam');
    await dock.getByRole('option', { name: 'Anteprima webcam', exact: true }).click();
    const preview = page.getByRole('dialog', { name: 'Anteprima webcam' });
    await expect(preview.locator('video')).toBeVisible();
    await expect(field).not.toBeVisible();
    expect(await page.locator('dialog[open]').count()).toBe(1);
    expect(page.url()).toBe(url);
    const tracks = await preview
      .locator('video')
      .evaluateHandle((node) =>
        node instanceof HTMLVideoElement && node.srcObject instanceof MediaStream ? node.srcObject.getTracks() : [],
      );
    if (attempt === 0) await page.keyboard.press('Escape');
    else {
      await page.evaluate(() => {
        history.pushState({}, '', '/desk/devices');
        dispatchEvent(new PopStateEvent('popstate'));
      });
    }
    await expect(preview).not.toBeVisible();
    await expect(trigger).toBeFocused();
    await expect
      .poll(() => tracks.evaluate((items) => items.map((track) => track.readyState)))
      .toEqual(['ended', 'ended']);
  }
  expect(mutations).toEqual([]);
  expect((await (await pc.get(`${SERVER_URL}/__fake/system`)).json()).calls).toEqual(before);
});

for (const configuration of ['missing', 'empty']) {
  test(`palette hides monitor actions with ${configuration} monitor configuration`, async ({ page }) => {
    const app = buildServer({
      dbPath: ':memory:',
      config: configuration === 'missing' ? emptyConfig : { ...emptyConfig, system: { monitors: [] } },
      deps: { run: createFakeDesktop() },
    });
    try {
      const response = await app.inject('/trpc/registry.list');
      const registry = response.json().result.data;
      expect(registry.some((action: { path: string }) => action.path.startsWith('system.monitor.'))).toBe(false);
      await page.route('**/trpc/*registry.list*', async (route) => {
        const actual = await route.fetch();
        const replies = await actual.json();
        const paths = new URL(route.request().url()).pathname.split('/trpc/')[1]?.split(',') ?? [];
        await route.fulfill({
          response: actual,
          json: replies.map((reply: unknown, index: number) =>
            paths[index] === 'registry.list' ? response.json() : reply,
          ),
        });
      });
      await page.goto('/desk');
      const palette = dockOf(page);
      await palette.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' }).click();
      const field = palette.getByRole('combobox', { name: 'Chiedi o esegui' });
      await field.fill('Blocca');
      await expect(palette.getByRole('option', { name: /^Blocca schermo/ })).toBeVisible();
      await field.fill('monitor');
      await expect(palette.getByRole('option', { name: /^Accendi o spegni monitor|^Orienta monitor/ })).toHaveCount(0);
      await expect(palette.getByRole('status', { name: 'Caricamento azioni' })).toHaveCount(0);
    } finally {
      await app.close();
    }
  });
}

test('one volume command retains its form and theme commands belong to Aspetto', async ({ page }) => {
  await page.goto('/desk');
  const palette = dockOf(page);
  await palette.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' }).click();
  const search = palette.getByRole('combobox', { name: 'Chiedi o esegui' });
  await search.fill('volume');
  await expect(palette.getByRole('option', { name: /(?:Imposta|Regola) volume/ })).toHaveCount(1);
  await palette.getByRole('option', { name: /Imposta volume/ }).click();
  await expect(palette.getByRole('spinbutton')).toBeVisible();
  await page.keyboard.press('Escape');
  await search.fill('tema');
  await expect(palette.getByRole('group', { name: 'Aspetto', exact: true }).getByRole('option')).not.toHaveCount(0);
});

test('dock search and Proposte chip share the expanded dock with proposals below the field', async ({ page, pc }) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  for (const version of ['dock-first', 'dock-second']) {
    await pc.post(`${SERVER_URL}/__fake/extraction`, { data: { version } });
    await pc.post('/trpc/extraction.preview', {
      data: { kind: 'mail', source: 'mail-messages', id: 'fixture:1' },
    });
  }
  try {
    await page.goto('/desk');
    const dock = dockOf(page);
    const searchTrigger = dock.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' });
    await searchTrigger.click();
    const field = dock.getByRole('combobox', { name: 'Chiedi o esegui' });
    await expect(field).toBeVisible();
    const viewAll = dock.getByRole('button', { name: 'Vedi tutte', exact: true });
    await expect(viewAll).toBeVisible();
    await expect(dock.getByText(/Altre \d+ in attesa/)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(field).not.toBeVisible();
    await expect(searchTrigger).toBeFocused();

    const proposalsChip = dock.getByRole('button', { name: /^Proposte:/ });
    await proposalsChip.click();
    await expect(field).toBeVisible();
    await expect(viewAll).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(field).not.toBeVisible();
    await expect(proposalsChip).toBeFocused();
  } finally {
    const pending: { result?: { data?: { review: { id: string } }[] } } = await (
      await pc.get('/trpc/extraction.pending')
    ).json();
    for (const item of pending.result?.data ?? []) {
      await pc.post('/trpc/extraction.reject', { data: { id: item.review.id } });
    }
    await pc.post(`${SERVER_URL}/__fake/extraction`, { data: {} });
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
  }
});
