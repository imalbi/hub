import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { restoreDesktop } from './desktop.ts';
import { expect, test } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';
import { dockOf } from './dock.ts';
import { chooseTheme, createFrom, restoreScheme, themeSettled, writeScheme } from './themes.ts';
import { contrastRatio, glassRatios, worstCoverRatios } from './contrast.ts';

const builtIn = ['Scuro', 'Chiaro', 'Muschio', 'Pietra', 'Notte', 'Brace', 'Laguna', 'Caelestia'];

test('muted mono labels on panels meet contrast in built-in themes', async ({ page }) => {
  for (const name of builtIn.slice(0, 7)) {
    await chooseTheme(page, name);
    await page.evaluate(() => {
      let sample = document.getElementById('mono-contrast-sample');
      if (!sample) {
        sample = document.createElement('div');
        sample.id = 'mono-contrast-sample';
        sample.className = 'bg-muted';
        sample.innerHTML = '<span class="text-caps text-muted-foreground">Etichetta</span>';
        document.body.append(sample);
      }
    });
    await expect.poll(() => contrastRatio(page.locator('#mono-contrast-sample span'))).toBeGreaterThanOrEqual(4.5);
  }
  await chooseTheme(page, 'Scuro');
});
const json = { 'content-type': 'application/json' };

async function deleteCustomThemes(pc: APIRequestContext) {
  const list = await (await pc.get('/trpc/theme.list')).json();
  for (const { id } of list.result.data)
    await pc.post('/trpc/theme.delete', { data: { id, confirmed: true }, headers: json });
}

const px = (value: string) => Number.parseFloat(value);
const backgroundOf = (locator: Locator) => locator.evaluate((element) => getComputedStyle(element).backgroundColor);
const rootVar = (page: Page, name: string) =>
  page.evaluate((property) => getComputedStyle(document.documentElement).getPropertyValue(property).trim(), name);
const radiusOf = (locator: Locator) => locator.evaluate((element) => getComputedStyle(element).borderTopLeftRadius);
const blurOf = (locator: Locator) => locator.evaluate((element) => getComputedStyle(element).backdropFilter);

const makerOf = (page: Page, name = 'Il tuo tema') => page.getByRole('form', { name });
/** A colour dot or a theme row is a label around a visually hidden radio: click the label, as a user does. */
const pick = (page: Page, name: string) =>
  page.locator('label', { has: page.getByRole('radio', { name, exact: true }) }).click();
const hueSlider = (maker: Locator) => maker.getByRole('slider', { name: 'Un colore', exact: true });
const handMadeLine = 'Questo tema ha colori scelti a mano. Se cambi colore, li sostituisci.';
const storedThemes = async (pc: APIRequestContext) => (await (await pc.get('/trpc/theme.list')).json()).result.data;

const darkCustom = {
  mode: 'dark',
  colors: {
    background: '#101418',
    foreground: '#e0e3e8',
    surface: '#1c2024',
    surfaceRaised: '#262a2f',
    muted: '#31353a',
    mutedForeground: '#c0c7cd',
    border: '#ffffff1a',
    primary: '#e0e3e8',
    primaryForeground: '#101418',
    accent: '#8ecff2',
    success: '#7dd69a',
    danger: '#ffb4ab',
  },
};

test.beforeEach(async ({ page }) => {
  await page.goto('/desk/settings/appearance');
});

test('every theme is one row with its name, a note and five swatches drawn in its own colors', async ({ page }) => {
  const rows = page.locator('fieldset li');
  await expect(rows).toHaveCount(builtIn.length + 1);
  const grounds = new Set<string>();
  for (const [index, name] of builtIn.entries()) {
    await expect(page.getByRole('radio', { name, exact: true })).toBeAttached();
    const swatches = rows.nth(index).locator('[data-theme] > span');
    await expect(swatches).toHaveCount(5);
    grounds.add(await backgroundOf(swatches.first()));
  }
  expect(grounds.size).toBe(builtIn.length);
  await expect(rows.first()).toContainText('neutro');
  await expect(rows.last().getByRole('button', { name: 'Crea un tema' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Duplica/ })).toHaveCount(0);
});

test('native controls follow the theme, so the date picker icon is readable in the dark ones', async ({ page }) => {
  const scheme = () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
  for (const [name, expected] of [
    ['Scuro', 'dark'],
    ['Chiaro', 'light'],
    ['Muschio', 'dark'],
    ['Pietra', 'light'],
    ['Notte', 'dark'],
    ['Brace', 'dark'],
    ['Laguna', 'dark'],
  ] as const) {
    await chooseTheme(page, name);
    await expect.poll(scheme).toBe(expected);
  }
  await chooseTheme(page, 'Scuro');
});

test('hovering a row tries the theme on the whole desk, leaving restores the chosen one', async ({ page }) => {
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'ink');
  await page.getByText('Pietra', { exact: true }).hover();
  await expect(html).toHaveAttribute('data-theme', 'stone');
  await page.mouse.move(0, 0);
  await expect(html).toHaveAttribute('data-theme', 'ink');
  await expect(page.getByRole('radio', { name: 'Scuro', exact: true })).toBeChecked();
});

test('the rows are a radio group: arrow keys choose, and the choice survives a reload', async ({ page }) => {
  await page.getByRole('radio', { name: 'Scuro', exact: true }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio', { name: 'Chiaro', exact: true })).toBeChecked();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper');
  await expect(page.getByRole('radio', { name: 'Chiaro', exact: true })).toBeChecked();
});

for (const theme of [
  { name: 'Notte', id: 'night', hue: '75', dot: 'Ambra' },
  { name: 'Brace', id: 'ember', hue: '35', dot: undefined },
  { name: 'Laguna', id: 'lagoon', hue: '350', dot: 'Rosa' },
]) {
  test(`${theme.name} applies on click, survives a reload and a theme created from it starts from its colour`, async ({
    page,
  }) => {
    const html = page.locator('html');
    await chooseTheme(page, theme.name);
    await expect(html).toHaveAttribute('data-theme', theme.id);
    await page.reload();
    await expect(html).toHaveAttribute('data-theme', theme.id);
    await expect(page.getByRole('radio', { name: theme.name, exact: true })).toBeChecked();
    await expect(html).toHaveCSS('color-scheme', 'dark');

    await page.getByRole('button', { name: 'Crea un tema' }).click();
    const maker = makerOf(page);
    await expect(hueSlider(maker)).toHaveValue(theme.hue);
    if (theme.dot) await expect(maker.getByRole('radio', { name: theme.dot, exact: true })).toBeChecked();
    await expect(maker.getByRole('button', { name: 'Scuro' })).toHaveAttribute('aria-pressed', 'true');
    await expect(maker.getByLabel('Nome')).toHaveValue(`${theme.name} personale`);
    await expect(maker.getByText(/^Si legge bene, \d+,\d:1$/)).toBeVisible();
    await maker.getByRole('button', { name: 'Annulla' }).click();
    await chooseTheme(page, 'Scuro');
  });
}

test('one colour and dark or light make a theme: live on the desk, saved, and the same when reopened', async ({
  page,
  pc,
}) => {
  try {
    await createFrom(page, 'Muschio');
    const maker = makerOf(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'draft');
    await expect(maker.getByRole('radio', { name: 'Verde', exact: true })).toBeChecked();
    // Nothing else to set: one slider, seven ready colours, dark or light.
    await expect(maker.getByRole('slider')).toHaveCount(1);
    await expect(maker.getByRole('radio')).toHaveCount(7);
    await expect(maker.locator('input[type="color"]')).toHaveCount(0);

    const before = { surface: await rootVar(page, '--surface'), accent: await rootVar(page, '--accent') };
    await pick(page, 'Viola');
    await expect.poll(() => rootVar(page, '--surface')).not.toBe(before.surface);
    await expect.poll(() => rootVar(page, '--accent')).not.toBe(before.accent);
    // Keyboard: the arrows move between the dots and along the spectrum.
    await maker.getByRole('radio', { name: 'Viola', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(maker.getByRole('radio', { name: 'Rosa', exact: true })).toBeChecked();
    await hueSlider(maker).focus();
    await page.keyboard.press('ArrowLeft');
    await expect(hueSlider(maker)).toHaveValue('349');
    await expect(maker.getByRole('radio', { checked: true })).toHaveCount(0);

    await themeSettled(page);
    const dark = await rootVar(page, '--background');
    await maker.getByRole('button', { name: 'Chiaro' }).click();
    await expect.poll(() => rootVar(page, '--background')).not.toBe(dark);
    await maker.getByLabel('Nome').fill('Bosco');
    await themeSettled(page);
    const chosen = { background: await rootVar(page, '--background'), accent: await rootVar(page, '--accent') };
    await maker.getByRole('button', { name: 'Salva' }).click();
    await expect(maker).toBeHidden();

    await expect(page.getByRole('radio', { name: 'Bosco', exact: true })).toBeChecked();
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', /^custom-\d+$/);
    await expect.poll(() => rootVar(page, '--background')).toBe(chosen.background);
    await expect.poll(() => rootVar(page, '--accent')).toBe(chosen.accent);

    await page.getByRole('button', { name: 'Modifica Bosco' }).click();
    const reopened = makerOf(page, 'Modifica tema');
    await expect(hueSlider(reopened)).toHaveValue('349');
    await expect(reopened.getByRole('button', { name: 'Chiaro' })).toHaveAttribute('aria-pressed', 'true');
    await expect(reopened.getByText(handMadeLine)).toHaveCount(0);
    await reopened.getByRole('button', { name: 'Annulla' }).click();

    // Deleting needs a hold; the device then falls back to Scuro.
    const remove = page.getByRole('button', { name: 'Tieni premuto per eliminare Bosco' });
    await remove.hover();
    await page.mouse.down();
    await expect(page.getByRole('radio', { name: 'Bosco', exact: true })).toHaveCount(0, { timeout: 5000 });
    await page.mouse.up();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'ink');
  } finally {
    await deleteCustomThemes(pc);
  }
});

test('a theme made by hand keeps its colors when renamed, and gives them up only when the colour moves', async ({
  page,
  pc,
}) => {
  try {
    const saved = await pc.post('/trpc/theme.save', {
      data: { name: 'Vecchio', base: 'ink', values: darkCustom },
      headers: json,
    });
    expect(saved.ok()).toBe(true);
    const [{ values: original }] = await storedThemes(pc);
    await page.reload();
    await page.getByRole('button', { name: 'Modifica Vecchio' }).click();
    const maker = makerOf(page, 'Modifica tema');
    await expect(maker.getByText(handMadeLine)).toBeVisible();
    await expect(maker.getByRole('radio', { checked: true })).toHaveCount(0);
    await expect.poll(() => rootVar(page, '--accent')).toBe('rgb(142, 207, 242)');
    // The mode already in use is not a change.
    await maker.getByRole('button', { name: 'Scuro' }).click();
    await expect(maker.getByText(handMadeLine)).toBeVisible();
    await maker.getByLabel('Nome').fill('Antico');
    await maker.getByRole('button', { name: 'Salva' }).click();
    await expect(maker).toBeHidden();
    await expect(page.getByRole('radio', { name: 'Antico', exact: true })).toBeChecked();
    expect((await storedThemes(pc))[0].values).toEqual(original);

    await page.getByRole('button', { name: 'Modifica Antico' }).click();
    await maker.getByRole('button', { name: 'Chiaro' }).click();
    await expect(maker.getByText(handMadeLine)).toHaveCount(0);
    await maker.getByRole('button', { name: 'Scuro' }).click();
    await pick(page, 'Corallo');
    await maker.getByRole('button', { name: 'Salva' }).click();
    await expect(maker).toBeHidden();
    const [{ values: made }] = await storedThemes(pc);
    expect(made.seed).toEqual({ baseHue: 25, baseChroma: 0.022, accentHue: 25, contrast: 70 });
    expect(made.manual).toEqual([]);
    expect(made.colors.accent).not.toBe(darkCustom.colors.accent);
  } finally {
    await deleteCustomThemes(pc);
  }
});

test('a colour taken from the screen is used, a cancelled pick changes nothing and a grey is refused', async ({
  page,
}) => {
  await page.addInitScript(() => {
    // Grey, then cancelled, then red.
    const picks = ['#808080', undefined, '#ff0000'];
    Object.defineProperty(window, 'EyeDropper', {
      configurable: true,
      value: class {
        open() {
          const sRGBHex = picks.shift();
          return sRGBHex ? Promise.resolve({ sRGBHex }) : Promise.reject(new DOMException('', 'AbortError'));
        }
      },
    });
  });
  await page.reload();
  await createFrom(page, 'Muschio');
  const maker = makerOf(page);
  const button = maker.getByRole('button', { name: 'Prendi un colore dallo schermo' });
  const grey = maker.getByText('Quel colore è quasi grigio: scegline uno più acceso.');
  await button.click();
  await expect(grey).toBeVisible();
  await expect(hueSlider(maker)).toHaveValue('145');
  await button.click();
  await expect(hueSlider(maker)).toHaveValue('145');
  await button.click();
  await expect(hueSlider(maker)).toHaveValue('29');
  await expect(grey).toHaveCount(0);
  await maker.getByRole('button', { name: 'Annulla' }).click();
});

test('without the EyeDropper API the button is not drawn', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'EyeDropper');
  });
  await page.reload();
  await createFrom(page, 'Scuro');
  await expect(hueSlider(makerOf(page))).toBeVisible();
  await expect(makerOf(page).getByRole('button', { name: 'Prendi un colore dallo schermo' })).toHaveCount(0);
});

// Under phone width Impostazioni is the phone page, which only picks a theme: the maker is a desk thing.
for (const viewport of [
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
]) {
  test(`the theme maker fits at ${viewport.width}x${viewport.height} with no sideways scroll`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await createFrom(page, 'Scuro');
    const maker = makerOf(page);
    await expect(maker.getByRole('button', { name: 'Salva' })).toBeInViewport({ ratio: 1 });
    await expect(maker.getByLabel('Nome')).toBeInViewport({ ratio: 1 });
    await expect(maker.getByText('Secondario', { exact: true })).toBeVisible();
    expect(
      await maker.evaluate((form) =>
        [form, ...form.querySelectorAll('div, ul')].every((element) => element.scrollWidth <= element.clientWidth),
      ),
    ).toBe(true);
    await maker.getByRole('button', { name: 'Annulla' }).click();
  });
}

test('Angoli scales the surface and panel radius, leaves pills alone and persists per device', async ({ page }) => {
  const surface = page.locator('[data-page-surface]');
  const panel = page.locator('[data-panel]').first();
  const rail = page.getByRole('navigation', { name: 'Zone' });
  const standard = { surface: await radiusOf(surface), panel: await radiusOf(panel), rail: await radiusOf(rail) };

  await page.getByRole('toolbar', { name: 'Angoli' }).getByRole('button', { name: 'Netti' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-radius', 'sharp');
  expect(px(await radiusOf(surface))).toBeLessThan(px(standard.surface));
  expect(px(await radiusOf(panel))).toBeLessThan(px(standard.panel));
  expect(await radiusOf(rail)).toBe(standard.rail);

  await page.getByRole('toolbar', { name: 'Angoli' }).getByRole('button', { name: 'Morbidi' }).click();
  expect(px(await radiusOf(surface))).toBeGreaterThan(px(standard.surface));
  expect(px(await radiusOf(panel))).toBeGreaterThan(px(standard.panel));

  await page.getByRole('toolbar', { name: 'Angoli' }).getByRole('button', { name: 'Netti' }).click();
  await page.reload();
  await expect(page.getByRole('toolbar', { name: 'Angoli' }).getByRole('button', { name: 'Netti' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(px(await radiusOf(surface))).toBeLessThan(px(standard.surface));
  await page.getByRole('toolbar', { name: 'Angoli' }).getByRole('button', { name: 'Standard' }).click();
});

test('Vetro off removes the blur from the rail and dock, and persists', async ({ page }) => {
  await page.goto('/desk/media');
  const rail = page.getByRole('navigation', { name: 'Zone' });
  await expect(page.locator('main').getByRole('region', { name: 'Media', exact: true })).toBeVisible();
  await expect(dockOf(page).locator(':scope > div').first()).toBeVisible();
  const blurred = async () => [await blurOf(rail), await blurOf(dockOf(page).locator(':scope > div').first())];
  expect((await blurred()).every((filter) => filter.startsWith('blur('))).toBe(true);

  await page.goto('/desk/settings/appearance');
  await page.getByRole('switch', { name: 'Vetro' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-glass', 'off');
  await page.reload();
  await expect(page.getByRole('switch', { name: 'Vetro' })).toHaveAttribute('aria-checked', 'false');
  await page.goto('/desk/media');
  await expect(page.locator('main').getByRole('region', { name: 'Media', exact: true })).toBeVisible();
  expect(await blurred()).toEqual(['none', 'none']);
  await page.keyboard.press('Escape');
  expect(await blurOf(dockOf(page).locator(':scope > div').first())).toBe('none');
  await page.keyboard.press('Escape');

  await page.goto('/desk/settings/appearance');
  await page.getByRole('switch', { name: 'Vetro' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-glass', 'on');
});

const lightCustom = {
  mode: 'light',
  colors: {
    background: '#ece9f2',
    foreground: '#1b1a22',
    surface: '#fbfafd',
    surfaceRaised: '#1b1a22',
    muted: '#dfdbe8',
    mutedForeground: '#5a566a',
    border: '#1b1a221a',
    primary: '#1b1a22',
    primaryForeground: '#fbfafd',
    accent: '#7a3fa8',
    success: '#2f7d4f',
    danger: '#b3261e',
  },
};

async function openMedia(page: Page, theme: string) {
  await page.goto('/desk/settings/appearance');
  await chooseTheme(page, theme);
  await page.getByRole('navigation', { name: 'Zone' }).getByRole('link', { name: 'Media', exact: true }).click();
  await expect(page.locator('main').getByRole('region', { name: 'Media', exact: true })).toBeVisible();
}

test('Vetro frosts the rail and dock on dark and light themes alike, and off removes it', async ({ page, pc }) => {
  const saved = await pc.post('/trpc/theme.save', {
    data: { name: 'Lilla', base: 'paper', values: lightCustom },
    headers: json,
  });
  expect(saved.ok()).toBe(true);
  const rail = page.getByRole('navigation', { name: 'Zone' });
  try {
    for (const theme of ['Scuro', 'Chiaro', 'Pietra', 'Lilla']) {
      await openMedia(page, theme);
      for (const surface of [rail, dockOf(page).locator(':scope > div').first()])
        expect(await blurOf(surface), `${theme} on`).toMatch(/^blur\(/);
      await page.keyboard.press('Escape');
    }
    await page.goto('/desk/settings/appearance');
    await page.getByRole('switch', { name: 'Vetro' }).click();
    for (const theme of ['Chiaro', 'Pietra', 'Lilla']) {
      await openMedia(page, theme);
      for (const surface of [rail, dockOf(page).locator(':scope > div').first()])
        expect(await blurOf(surface), `${theme} off`).toBe('none');
      await page.keyboard.press('Escape');
    }
  } finally {
    await page.goto('/desk/settings/appearance');
    if ((await page.getByRole('switch', { name: 'Vetro' }).getAttribute('aria-checked')) === 'false')
      await page.getByRole('switch', { name: 'Vetro' }).click();
    await chooseTheme(page, 'Scuro');
    await deleteCustomThemes(pc);
  }
});

/** The color a CSS variable resolves to, as bytes (a canvas converts any color syntax, color-mix included). */
function pixelOf(page: Page, name: string) {
  return page.evaluate((property) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No canvas');
    context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(property);
    context.fillRect(0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  }, name);
}

test('Sfondo: plain has no glow or cover, Alone is the glow, Copertina adds the cover and keeps text at 4.5:1', async ({
  page,
}) => {
  const backdrop = page.locator('.desk-backdrop');
  const cover = backdrop.locator('img');
  const group = page.getByRole('toolbar', { name: 'Sfondo' });
  const glow = () => backdrop.evaluate((element) => getComputedStyle(element).backgroundImage);
  try {
    // The fake player is always playing, so the Media page has art in every mode but Tinta unita.
    await page.goto('/desk/settings/appearance');
    await group.getByRole('button', { name: 'Tinta unita' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-backdrop', 'plain');
    expect(await glow()).toBe('none');
    await page.goto('/desk/media');
    await expect(cover).toHaveCount(1);
    await expect(cover).toBeHidden();

    await page.goto('/desk/settings/appearance');
    await group.getByRole('button', { name: 'Alone' }).click();
    expect(await glow()).toContain('radial-gradient');
    await expect(cover).toHaveCount(0);

    await group.getByRole('button', { name: 'Copertina' }).click();
    await expect(cover).toBeVisible();
    for (const theme of ['Scuro', 'Chiaro', 'Muschio', 'Pietra', 'Notte', 'Brace', 'Laguna']) {
      await chooseTheme(page, theme);
      const { alpha, foreground, muted } = await worstCoverRatios(page);
      expect(alpha, theme).toBeGreaterThan(0);
      expect(foreground, `${theme} text`).toBeGreaterThanOrEqual(4.5);
      expect(muted, `${theme} secondary text`).toBeGreaterThanOrEqual(4.5);
    }
    await chooseTheme(page, 'Scuro');

    // Nothing plays: the cover is gone and the glow remains, as with Alone.
    await page.request.post(`${SERVER_URL}/__fake/player`, { data: { gone: true } });
    await expect(cover).toHaveCount(0);
    expect(await glow()).toContain('radial-gradient');
    await page.reload();
    await expect(group.getByRole('button', { name: 'Copertina' })).toHaveAttribute('aria-pressed', 'true');
  } finally {
    await restoreDesktop(page.request);
  }
});

test('on a light theme Alone is a tinted glow, and text on the glass keeps 4.5:1 with Alone and with the worst cover', async ({
  page,
}) => {
  const group = page.getByRole('toolbar', { name: 'Sfondo' });
  try {
    for (const theme of ['Chiaro', 'Pietra']) {
      await page.goto('/desk/settings/appearance');
      await chooseTheme(page, theme);
      await group.getByRole('button', { name: 'Alone' }).click();
      const backdrop = page.locator('.desk-backdrop');
      expect(await backdrop.evaluate((element) => getComputedStyle(element).backgroundImage), theme).toContain(
        'radial-gradient',
      );
      // The glow is not the page color: that is what the glass has to blur.
      expect(await pixelOf(page, '--backdrop-glow'), `${theme} glow`).not.toEqual(await pixelOf(page, '--background'));
      for (const mode of ['Alone', 'Copertina']) {
        await group.getByRole('button', { name: mode }).click();
        await themeSettled(page);
        const { foreground, muted } = await glassRatios(page);
        expect(foreground, `${theme} ${mode} text`).toBeGreaterThanOrEqual(4.5);
        expect(muted, `${theme} ${mode} secondary text`).toBeGreaterThanOrEqual(4.5);
      }
    }
  } finally {
    await restoreDesktop(page.request);
    await chooseTheme(page, 'Scuro');
  }
});

test('the Caelestia theme follows the scheme file live and falls back when its text would not read', async ({
  page,
}) => {
  try {
    await chooseTheme(page, 'Caelestia');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'caelestia');
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(16, 20, 24)');

    writeScheme((scheme) => {
      scheme.colours.background = '202830';
    });
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(32, 40, 48)', { timeout: 5000 });

    writeScheme((scheme) => {
      scheme.colours.onBackground = scheme.colours.background ?? '';
    });
    await expect(page.getByText('Testo poco leggibile: uso Scuro')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'ink');
  } finally {
    restoreScheme();
  }
});

test('the tab bar recess shadow follows the Hub theme mode instead of the OS color scheme', async ({ page, pc }) => {
  const lightShadow = /rgba\(0, 0, 0, 0\.09\).*rgba\(255, 255, 255, 0\.7\)/;
  const darkShadow = /rgba\(0, 0, 0, 0\.45\).*rgba\(255, 255, 255, 0\.07\)/;
  const recessOf = () =>
    page.getByRole('tablist', { name: 'Sezioni' }).evaluate((tablist) => {
      const container = tablist.parentElement?.parentElement;
      return container ? getComputedStyle(container).boxShadow : '';
    });

  const savedLight = await pc.post('/trpc/theme.save', {
    data: { name: 'Lilla', base: 'paper', values: lightCustom },
    headers: json,
  });
  const savedDark = await pc.post('/trpc/theme.save', {
    data: { name: 'Notturno', base: 'ink', values: darkCustom },
    headers: json,
  });
  expect(savedLight.ok()).toBe(true);
  expect(savedDark.ok()).toBe(true);

  const cases = [
    { name: 'Scuro', os: 'light', expected: darkShadow },
    { name: 'Chiaro', os: 'dark', expected: lightShadow },
    { name: 'Muschio', os: 'light', expected: darkShadow },
    { name: 'Pietra', os: 'dark', expected: lightShadow },
    { name: 'Lilla', os: 'dark', expected: lightShadow },
    { name: 'Notturno', os: 'light', expected: darkShadow },
  ] as const;

  try {
    for (const entry of cases) {
      await page.emulateMedia({ colorScheme: entry.os });
      await page.goto('/desk/settings/appearance');
      await chooseTheme(page, entry.name);
      await page.getByRole('navigation', { name: 'Zone' }).getByRole('link', { name: 'Sistema', exact: true }).click();
      await expect(page.getByRole('tablist', { name: 'Sezioni' })).toBeVisible();
      await expect.poll(recessOf, { message: `${entry.name} with OS ${entry.os}` }).toMatch(entry.expected);
    }
  } finally {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/desk/settings/appearance');
    await chooseTheme(page, 'Scuro');
    await deleteCustomThemes(pc);
  }
});

test('the PC follows the theme shared with its bar and changes it from Aspetto, until sharing stops', async ({
  page,
  pc,
}) => {
  const share = (choice: unknown) => pc.post('/trpc/theme.choose', { data: { choice }, headers: json });
  const shared = async () => (await (await pc.get('/trpc/theme.choice')).json()).result.data;
  const html = page.locator('html');
  try {
    await chooseTheme(page, 'Laguna');
    await expect(page.getByText('Vale per questo schermo')).toBeVisible();
    expect(await shared()).toBeNull();

    await share({ id: 'mio-1', name: 'Mare di notte', values: darkCustom });
    await expect(page.getByRole('radio', { name: 'Mare di notte' })).toBeChecked();
    await expect(page.getByText('Cambia insieme alla barra')).toBeVisible();
    await themeSettled(page);
    expect(await rootVar(page, '--accent')).toBe('rgb(142, 207, 242)');
    await page.reload();
    await expect(page.getByRole('radio', { name: 'Mare di notte' })).toBeChecked();

    await chooseTheme(page, 'Muschio');
    await expect.poll(shared).toEqual({ id: 'moss', name: 'Muschio' });
    await expect(page.getByRole('radio', { name: 'Mare di notte' })).toHaveCount(0);

    await share(null);
    await expect(page.getByText('Vale per questo schermo')).toBeVisible();
    await expect(html).toHaveAttribute('data-theme', 'moss');
  } finally {
    await share(null);
  }
});

test('a typed theme name waits through Esc until Annulla', async ({ page }) => {
  await createFrom(page, 'Muschio');
  const maker = makerOf(page);
  const name = maker.getByLabel('Nome');
  const initial = await name.inputValue();
  await name.fill('Berenice');
  await page.keyboard.press('Escape');
  await expect(maker).toBeHidden();
  await page.getByRole('button', { name: 'Crea un tema' }).click();
  await expect(name).toHaveValue('Berenice');
  await maker.getByRole('button', { name: 'Annulla' }).click();
  await page.getByRole('button', { name: 'Crea un tema' }).click();
  await expect(name).toHaveValue(initial);
});
