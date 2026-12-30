import { expect, test } from './fixtures.ts';
import { answerQueries } from './desktop.ts';
import { freezePomodoro } from './pomodoro-visual.ts';
import { chooseTheme } from './themes.ts';
import { deskRem } from './desk-scale.ts';
import { settled } from './dock.ts';

const examples = process.env.HUB_EXAMPLE_MODULES === '1';

// Each page with a landmark that proves it has rendered, so "nothing here" below cannot pass on an empty screen.
const pages = [
  { path: '/desk/media', landmark: { role: 'region', name: 'Media' } },
  { path: '/desk/system', landmark: { role: 'region', name: 'Questo PC' } },
  { path: '/desk/devices', landmark: { role: 'region', name: 'Chi ha accesso' } },
  { path: '/desk/settings', landmark: { role: 'navigation', name: 'Sezioni' } },
] as const;

// Zone pages and Panoramica share one surface.
const surfacePages = [
  { path: '/desk', landmark: { role: 'region', name: 'Widget' } },
  { path: '/desk/media', landmark: { role: 'region', name: 'Media' } },
  { path: '/desk/system', landmark: { role: 'region', name: 'Questo PC' } },
  { path: '/desk/devices', landmark: { role: 'region', name: 'Chi ha accesso' } },
] as const;

for (const { path, landmark } of surfacePages) {
  test(`${path} has one page surface with flat inner panels, its tabs inside it and no spacer row`, async ({
    page,
  }) => {
    await page.goto(path);
    await expect(page.getByRole('region', { name: landmark.name }).first()).toBeVisible();
    await settled(page);
    const surface = page.locator('[data-page-surface]');
    await expect(surface).toHaveCount(1);
    const look = await surface.evaluate((el) => {
      const style = getComputedStyle(el);
      const root = parseFloat(getComputedStyle(document.documentElement).fontSize);
      return {
        radius: style.borderTopLeftRadius,
        padding: getComputedStyle(el.querySelector('[data-page-scroller]') ?? el).paddingLeft,
        bottomGap: window.innerHeight - el.getBoundingClientRect().bottom,
        top: el.getBoundingClientRect().top,
        root,
      };
    });
    // Radius xl and padding lg, one xl gap to the window bottom (the same as the top padding of the desk).
    const mainTop = await page.locator('main').evaluate((main) => parseFloat(getComputedStyle(main).paddingTop));
    const rem = deskRem(page.viewportSize()!.width);
    // Every surface reserves mb-3xl for the always-present dock.
    expect(look.bottomGap).toBe(2 * mainTop);
    expect(parseFloat(look.radius)).toBeGreaterThan(parseFloat(look.padding));
    const island = page.locator('[data-page-island]');
    const tabs = page.getByRole('tablist');
    if (await tabs.count()) {
      await expect(island).toHaveCount(1);
      const box = await island.boundingBox();
      const frame = await surface.boundingBox();
      expect(box!.y).toBeLessThan(frame!.y);
      expect(box!.y + box!.height).toBeGreaterThan(frame!.y);
      expect(Math.abs(box!.y - mainTop)).toBeLessThanOrEqual(1);
      expect(Math.abs(look.top - (mainTop + 1.875 * rem))).toBeLessThanOrEqual(1);
      const tabBox = await tabs.boundingBox();
      expect(tabBox!.x).toBeLessThan(frame!.x + frame!.width / 4);
    } else {
      // No tabs: the frame keeps the island's room anyway, so its top never moves between pages (owner, 2026-12-01).
      expect(Math.abs(look.top - (mainTop + 1.875 * rem))).toBeLessThanOrEqual(1);
    }
    // The 1px line the boards draw around the surface (step 47b).
    await expect(surface).toHaveCSS('border-top-width', '1px');
    await expect(surface).toHaveCSS('border-top-style', 'solid');
    // Inner panels: never inside another, never with a border.
    const panels = await page.evaluate(() => ({
      nested: document.querySelectorAll('[data-panel] [data-panel]').length,
      // Panoramica's widget cells keep a hairline, as board I1 draws them (step 68); page panels have none.
      bordered: [...document.querySelectorAll('[data-panel]')].filter(
        (el) => !el.closest('[data-widget]') && getComputedStyle(el).borderTopWidth !== '0px',
      ).length,
      outside: [...document.querySelectorAll('[data-panel]')].filter((el) => !el.closest('[data-page-surface]')).length,
      count: document.querySelectorAll('[data-panel]').length,
    }));
    expect(panels.nested).toBe(0);
    expect(panels.bordered).toBe(0);
    expect(panels.outside).toBe(0);
    // Musica is one surface split by a dashed line (library and content are one thing), so it has no inner panel.
    if (path !== '/desk/media') expect(panels.count).toBeGreaterThan(0);
  });
}

test(
  'every desk page puts its frame top in the same place, with the island at the top inset when shown',
  { tag: '@example' },
  async ({ page }) => {
    for (const { path, landmark } of pages) {
      await page.goto(path);
      await expect(page.getByRole(landmark.role, { name: landmark.name }).first()).toBeVisible();
      await settled(page);
      const mainTop = await page.locator('main').evaluate((main) => parseFloat(getComputedStyle(main).paddingTop));
      const rem = deskRem(page.viewportSize()!.width);
      const frame = (await page.locator('[data-page-surface]').boundingBox())!;
      expect(Math.abs(frame.y - (mainTop + 1.875 * rem)), path).toBeLessThanOrEqual(1);
      const island = page.locator('[data-page-island]');
      if (await island.isVisible())
        expect(Math.abs((await island.boundingBox())!.y - mainTop), path).toBeLessThanOrEqual(1);
    }
  },
);

for (const { path, landmark } of pages) {
  test(`${path} is a page: no Modifica, no widget grid`, async ({ page }) => {
    await page.goto(path);
    await expect(page.getByRole(landmark.role, { name: landmark.name }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Modifica', exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Widget', exact: true })).toHaveCount(0);
    await expect(page.locator('[data-widget]')).toHaveCount(0);
  });
}

test('Impostazioni shows the Aspetto picker and a chosen theme applies', async ({ page }) => {
  await page.goto('/desk/settings/appearance');
  await expect(page.getByRole('heading', { level: 1, name: 'Impostazioni' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Aspetto' })).toBeVisible();
  // Aspetto is a page of its own under the settings list, not a tab: no bar.
  await expect(page.getByRole('tablist')).toHaveCount(0);
  await chooseTheme(page, 'Chiaro');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper');
  await page.evaluate(() => localStorage.removeItem('hub.theme'));
});

test('the core settings actions stay in view while the form scrolls past it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 520 });
  await page.goto('/desk/settings/core');
  const save = page.getByRole('button', { name: 'Salva e riavvia' });
  await expect(save).toBeVisible();
  // Sticky lasts as long as the form does, so scroll part of the way, not to the end of the longer settings list.
  // The settings page scrolls in its own column of the surface.
  const scroller = page.locator('[data-page-surface] section.overflow-y-auto');
  await scroller.evaluate((el) => el.scrollTo(0, 200));
  expect(await scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(save).toBeInViewport();
});

test('the content scrolls to the last row while the title stays fixed', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 500 });
  await page.goto('/desk/system');
  // The Server reading is the last thing on the page, at the foot of the Audio panel.
  const outputs = page.getByRole('region', { name: 'Server' });
  await expect(outputs).toBeVisible();
  // Sistema has tabs (Sistema, Job), so its tab panel is the scroller under the fixed bar.
  const content = page.locator('[data-page-scroller]');
  const title = page.getByRole('heading', { level: 1, name: 'Sistema' });
  await content.hover();
  await expect
    .poll(() =>
      page
        .locator('main')
        .evaluate(
          (element) =>
            element
              .getAnimations({ subtree: true })
              .filter(
                (animation) =>
                  animation.playState === 'running' && Number.isFinite(animation.effect?.getComputedTiming().endTime),
              ).length,
        ),
    )
    .toBe(0);
  const before = await title.boundingBox();
  await page.mouse.wheel(0, 3000);
  await expect.poll(() => content.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  const after = await title.boundingBox();
  expect(after?.y).toBe(before?.y);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  const last = await outputs.boundingBox();
  if (!last) throw new Error('missing box');
  expect(last.y + last.height).toBeLessThanOrEqual(500);
  // The surface ends one gutter above the window bottom, like the tabs start one gutter below the top.
  const top = await page.locator('main').evaluate((main) => parseFloat(getComputedStyle(main).paddingTop));
  const surface = await page.locator('[data-page-surface]').boundingBox();
  expect(500 - (surface!.y + surface!.height)).toBe(2 * top);
});

if (examples) {
  test(
    'Dispositivi has two tabs: click and arrows switch them, the URL follows and a reload keeps the tab',
    { tag: '@example' },
    async ({ page }) => {
      await page.goto('/desk/devices');
      const tabs = page.getByRole('tablist', { name: 'Sezioni' });
      const devices = tabs.getByRole('tab', { name: 'Dispositivi' });
      const hello = tabs.getByRole('tab', { name: 'Esempio' });
      const indicator = tabs.locator('svg path').first();
      async function indicatorDistance(tab: typeof devices) {
        const tabBox = await tab.boundingBox();
        if (!tabBox) throw new Error('tab has no box');
        const indicatorX = await indicator.evaluate((element) => {
          if (!(element instanceof SVGPathElement)) return Number.NaN;
          const svg = element.ownerSVGElement;
          return element.getBBox().x + (svg?.getBoundingClientRect().x ?? 0);
        });
        return Math.abs(indicatorX - tabBox.x);
      }
      await expect(tabs.getByRole('tab')).toHaveText(['Dispositivi', 'Esempio']);
      await expect(devices).toHaveAttribute('aria-selected', 'true');
      await expect.poll(() => indicatorDistance(devices)).toBeLessThan(4);
      await expect(page.getByRole('tabpanel')).toContainText('Genera codice');
      await expect(page).toHaveURL(/\/desk\/devices$/);
      const entries = await page.evaluate(() => history.length);

      await hello.click();
      await expect(hello).toHaveAttribute('aria-selected', 'true');
      await expect(page).toHaveURL(/\/desk\/devices\?tab=hello$/);
      await expect.poll(() => indicatorDistance(hello)).toBeLessThan(4);
      await expect(page.getByRole('tabpanel').getByRole('region', { name: 'Esempio', exact: true })).toBeVisible();
      await expect(hello).toBeFocused();
      await page.keyboard.press('ArrowLeft');
      await expect(devices).toHaveAttribute('aria-selected', 'true');
      await expect(devices).toBeFocused();
      await expect(page).toHaveURL(/\/desk\/devices$/);
      await page.keyboard.press('End');
      await expect(hello).toHaveAttribute('aria-selected', 'true');
      await page.keyboard.press('Home');
      await expect(devices).toHaveAttribute('aria-selected', 'true');
      // A click replaces the history entry: no trail of tabs behind the back button.
      expect(await page.evaluate(() => history.length)).toBe(entries);

      await hello.click();
      await page.reload();
      await expect(page.getByRole('tab', { name: 'Esempio' })).toHaveAttribute('aria-selected', 'true');
      await expect(page).toHaveURL(/\/desk\/devices\?tab=hello$/);
    },
  );

  test(
    'a deep link opens its tab and an unknown tab falls back to the first',
    { tag: '@example' },
    async ({ page }) => {
      await page.goto('/desk/devices?tab=hello');
      await expect(page.getByRole('tab', { name: 'Esempio' })).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByRole('tabpanel').getByRole('region', { name: 'Esempio', exact: true })).toBeVisible();
      await page.goto('/desk/devices?tab=nope');
      await expect(page.getByRole('tab', { name: 'Dispositivi' })).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByRole('tabpanel')).toContainText('Genera codice');
    },
  );

  test(
    'a section turns a one-tab page into a page with a bar, and the tab bar matches the baseline',
    { tag: '@example' },
    async ({ page }) => {
      await freezePomodoro(page);
      await answerQueries(page, {
        health: { ok: true, uptime: 42 },
        'devices.list': [],
        'agents.localCalls': [],
        'agents.localCallsToday': 0,
      });
      await page.goto('/desk/devices');
      await expect(page.getByRole('tablist', { name: 'Sezioni' })).toBeVisible();
      await page.evaluate(async () => {
        await document.fonts.ready;
      });
      await page.mouse.move(0, 0);
      // The example row shows a greeting count that other example specs raise.
      await expect(page).toHaveScreenshot('desk-devices-tabs.png', {
        animations: 'disabled',
        mask: [page.getByRole('group', { name: 'Esempio', exact: true })],
      });
    },
  );
} else {
  test('without a section Dispositivi shows no tab bar and ?tab= changes nothing', async ({ page }) => {
    await page.goto('/desk/devices?tab=hello');
    await expect(page.getByRole('region', { name: 'Chi ha accesso' }).first()).toBeVisible();
    await expect(page.getByRole('tablist')).toHaveCount(0);
  });
}

test('Impostazioni is one surface with the list and the open page as two inner panels, no bordered panel', async ({
  page,
}) => {
  await page.goto('/desk/settings/core');
  await expect(page.getByRole('navigation', { name: 'Sezioni' })).toBeVisible();
  // The loading skeleton has its own "Essenziale" panel, which the form replaces: measure the loaded page only.
  await expect(page.getByRole('region', { name: 'Essenziale' })).toBeVisible();
  await expect(page.getByRole('status', { name: 'Carico le impostazioni' })).toHaveCount(0);
  await expect(page.locator('[data-page-surface]')).toHaveCount(1);
  await expect(page.locator('[data-page-surface]')).toHaveCSS('border-top-width', '1px');
  const list = page.getByRole('navigation', { name: 'Sezioni' });
  await expect(list).toHaveAttribute('data-panel', '');
  const panels = await page.evaluate(() => ({
    nested: document.querySelectorAll('[data-panel] [data-panel]').length,
    bordered: [...document.querySelectorAll('[data-panel]')].filter(
      (el) => getComputedStyle(el).borderTopWidth !== '0px',
    ).length,
    outside: [...document.querySelectorAll('[data-panel]')].filter((el) => !el.closest('[data-page-surface]')).length,
    // Any bordered card left in the page would be a Panel drawn outside the surface context.
    cards: [...document.querySelectorAll('main section')].filter(
      (el) => el.classList.contains('rounded-xl') && el.classList.contains('border'),
    ).length,
  }));
  expect(panels).toEqual({ nested: 0, bordered: 0, outside: 0, cards: 0 });
  // The page opens beside the list, inside the surface.
  const surface = await page.locator('[data-page-surface]').boundingBox();
  const listBox = await list.boundingBox();
  const essential = await page.getByRole('region', { name: 'Essenziale' }).boundingBox();
  expect(surface && listBox && essential && essential.x >= listBox.x + listBox.width).toBe(true);
  expect(surface && essential && essential.x + essential.width <= surface.x + surface.width).toBe(true);
});

test('the surface line is 1px in paper too', async ({ page }) => {
  await page.goto('/desk/settings/appearance');
  await chooseTheme(page, 'Chiaro');
  try {
    await page.goto('/desk/devices');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'paper');
    await expect(page.locator('[data-page-surface]')).toHaveCSS('border-top-width', '1px');
  } finally {
    await page.evaluate(() => localStorage.removeItem('hub.theme'));
  }
});

test('surface reserves its gutter when content does not overflow', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/desk/system');
  const panel = page.locator('[data-panel]').first();
  await expect(panel).toBeVisible();
  const right = (await panel.boundingBox())!.x + (await panel.boundingBox())!.width;
  const surface = page.locator('[data-page-scroller]');
  await surface.evaluate((element) => {
    const extra = document.createElement('div');
    extra.style.height = '2000px';
    element.lastElementChild?.append(extra);
  });
  const after = (await panel.boundingBox())!;
  expect(Math.abs(after.x + after.width - right)).toBeLessThanOrEqual(1);
});

for (const width of [1920, 3840]) {
  test(`Dispositivi shows last access, peer IP and pairing expiry at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 3840 ? 2160 : 1080 });
    await page.clock.setFixedTime(new Date('2026-11-25T12:00:00Z'));
    await answerQueries(page, {
      'devices.list': [
        {
          id: 901,
          name: 'Test phone',
          scope: 'deck',
          lastSeenAt: Date.parse('2026-11-25T11:58:00Z'),
          lastSeenIp: '2001:db8:1234:5678:abcd:ef01:2345:6789',
          expiresAt: Date.parse('2027-02-23T12:00:00Z'),
        },
        {
          id: 902,
          name: 'Old phone',
          scope: 'deck',
          lastSeenAt: Date.parse('2026-11-24T12:00:00Z'),
          lastSeenIp: null,
          expiresAt: Date.parse('2026-11-25T11:00:00Z'),
        },
      ],
    });
    await page.goto('/desk/devices');
    const phones = page.getByRole('region', { name: 'Telefoni e tablet' });
    await expect(phones.getByText('Ultimo indirizzo: 2001:db8:1234:5678:abcd:ef01:2345:6789')).toBeVisible();
    await expect(phones.getByText('Abbinamento valido fino al 23/02/2027')).toBeVisible();
    await expect(phones.getByText('Abbinamento scaduto: genera un nuovo codice')).toBeVisible();
    await expect(phones).toHaveScreenshot(`device-token-metadata-${width}.png`);
  });
}

for (const viewport of [
  { width: 3840, height: 2160 },
  { width: 1920, height: 1080 },
  { width: 1440, height: 900 },
]) {
  test(`shared scrolling keeps Desk frames bounded at ${viewport.width}x${viewport.height}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    for (const { path, landmark } of [
      ...surfacePages,
      { path: '/desk/calendar', landmark: { role: 'toolbar', name: 'Vista' } },
      { path: '/desk/settings/core', landmark: { role: 'navigation', name: 'Sezioni' } },
    ] as const) {
      await page.goto(path);
      await expect(page.getByRole(landmark.role, { name: landmark.name, exact: true })).toBeVisible();
      const surface = page.locator('[data-page-surface]');
      await expect(surface).toBeVisible();
      const geometry = await surface.evaluate((element) => {
        const fill = element.closest('[data-fill]');
        const grid = fill?.parentElement;
        const shell = grid?.parentElement;
        const frame = element.getBoundingClientRect();
        return {
          fills: document.querySelectorAll('main [data-fill]').length,
          shellOverflow: shell && getComputedStyle(shell).overflowY,
          conditionalClasses: `${shell?.className} ${grid?.className}`.includes(':has('),
          scrollX: window.scrollX,
          scrollY: window.scrollY,
          documentOverflow: document.documentElement.scrollWidth - window.innerWidth,
          frameFits: frame.x >= 0 && frame.right <= innerWidth && frame.y >= 0 && frame.bottom <= innerHeight,
        };
      });
      expect(geometry).toEqual({
        fills: 1,
        shellOverflow: 'hidden',
        conditionalClasses: false,
        scrollX: 0,
        scrollY: 0,
        documentOverflow: 0,
        frameFits: true,
      });
      await page.screenshot({
        path: testInfo.outputPath(`${path.replaceAll('/', '-')}-${viewport.width}.png`),
        animations: 'disabled',
      });
    }
  });
}

test('shared scrolling has one horizontal padding owner and a stationary island', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 500 });
  await page.goto('/desk/system');
  const scroller = page.locator('[data-page-scroller]');
  const island = page.locator('[data-page-island]');
  await expect(page.getByRole('region', { name: 'Server' })).toBeVisible();
  await expect(scroller).toHaveCSS('scrollbar-gutter', 'stable');
  await expect(island).toBeVisible();
  const before = await island.boundingBox();
  const padding = await scroller.evaluate((element) => parseFloat(getComputedStyle(element).paddingLeft));
  expect(padding).toBeGreaterThan(0);
  await scroller.evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect((await island.boundingBox())?.y).toBe(before?.y);
  await expect(page.getByRole('region', { name: 'Server' })).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('system-scrolled.png'), animations: 'disabled' });
});

test(
  'shared scrolling reserves gutters only on large settings and devices panes',
  { tag: '@example' },
  async ({ page }) => {
    for (const path of ['/desk/settings/core', '/desk/devices']) {
      await page.goto(path);
      const surface = page.locator('[data-page-surface]');
      await expect(surface).toBeVisible();
      const panes = surface.locator('.overflow-y-auto');
      // The services column exists only when a module contributes device rows.
      await expect(panes).toHaveCount(path === '/desk/devices' && !examples ? 1 : 2);
      for (const pane of await panes.all()) {
        await expect(pane).toHaveCSS('scrollbar-gutter', 'stable');
        // Synthetic content exercises both scrollbar states without personal fixture data.
        const widths = await pane.evaluate((element) => {
          const probe = document.createElement('div');
          probe.style.cssText = 'height:1px;flex-shrink:0;width:100%';
          element.replaceChildren(probe);
          const before = probe.getBoundingClientRect().width;
          probe.style.height = '5000px';
          const after = probe.getBoundingClientRect().width;
          return { before, after, overflows: element.scrollHeight > element.clientHeight };
        });
        expect(widths.overflows).toBe(true);
        expect(widths.after).toBe(widths.before);
      }
    }
    await page.goto('/desk');
    await expect(page.getByRole('region', { name: 'Widget', exact: true })).toBeVisible();
    const smallGutters = await page
      .locator('[data-widget]')
      .evaluateAll((widgets) =>
        widgets.flatMap((widget) =>
          [...widget.querySelectorAll('*')]
            .filter((element) => getComputedStyle(element).overflowY === 'auto')
            .map((element) => getComputedStyle(element).scrollbarGutter),
        ),
      );
    expect(smallGutters).toEqual([]);

    await page.goto('/desk/settings/appearance');
    await page.getByRole('button', { name: 'Crea un tema' }).click();
    const form = page.getByRole('form', { name: 'Il tuo tema' });
    await expect(form.locator('.overflow-y-auto')).toHaveCSS('scrollbar-gutter', 'auto');
    await page.keyboard.press('Escape');
  },
);

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
]) {
  test(`nine-zone rail fits and keeps reachable targets at ${viewport.width}x${viewport.height}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    await page.goto('/desk/devices');
    const rail = page.getByRole('navigation', { name: 'Zone', exact: true });
    const status = rail.getByRole('status', { name: 'Connesso', exact: true });
    await expect(status).toBeVisible();
    // Exercise the observed nine-zone layout without loading personal modules.
    await rail.evaluate((nav) => {
      const group = nav.querySelector('[data-rail-indicator]')?.parentElement;
      const link = group?.querySelector('a');
      if (!group || !link) throw new Error('Missing rail links');
      while (group.querySelectorAll('a').length < 9) {
        const copy = link.cloneNode(true);
        if (!(copy instanceof HTMLAnchorElement)) throw new Error('Missing rail anchor');
        copy.removeAttribute('aria-current');
        copy.setAttribute('aria-label', `Fixture zone ${group.querySelectorAll('a').length + 1}`);
        group.append(copy);
      }
    });
    const geometry = await rail.evaluate((nav) => {
      const rect = nav.getBoundingClientRect();
      const output = nav.querySelector('output')?.getBoundingClientRect();
      const group = nav.querySelector('[data-rail-indicator]')?.parentElement;
      return {
        top: rect.top,
        bottom: rect.bottom,
        statusBottom: output?.bottom ?? Infinity,
        root: getComputedStyle(document.documentElement).fontSize,
        targets: [...nav.querySelectorAll('a, button, output')].map((el) => el.getBoundingClientRect().height),
        gap: group ? getComputedStyle(group).rowGap : '',
      };
    });
    const rem = deskRem(viewport.width);
    expect(geometry.root).toBe(`${rem}px`);
    expect.soft(Math.abs(geometry.top - 2 * rem)).toBeLessThanOrEqual(1);
    expect.soft(geometry.bottom).toBeLessThanOrEqual(viewport.height);
    expect.soft(geometry.statusBottom).toBeLessThanOrEqual(viewport.height);
    for (const height of geometry.targets) expect(height).toBeGreaterThanOrEqual(44);
    if (viewport.height >= 1080) {
      expect(geometry.targets.every((height) => height === 66)).toBe(true);
      expect(geometry.gap).toBe('12px');
      const expectedBottom = viewport.height - (4 * rem - 66 / 2 - 0.5 * rem);
      expect(Math.abs(geometry.bottom - expectedBottom)).toBeLessThanOrEqual(1);
    }
    const links = await rail.getByRole('link').all();
    await links[0].focus();
    for (const [index, link] of links.entries()) {
      if (index > 0) await page.keyboard.press('Tab');
      await expect(link).toBeFocused();
      await expect(link).toBeInViewport({ ratio: 1 });
    }
    await page.mouse.move(viewport.width / 2, 0);
    await page.screenshot({ path: testInfo.outputPath(`rail-${viewport.width}.png`), animations: 'disabled' });
  });
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
]) {
  test(
    `core fill panes clip corners and separate content from tracks at ${viewport.width}x${viewport.height}`,
    { tag: '@example' },
    async ({ page }) => {
      await page.setViewportSize(viewport);
      for (const path of ['/desk/settings/appearance', '/desk/devices', '/desk/calendar']) {
        await page.goto(path);
        const surface = page.locator('[data-page-surface]');
        await expect(surface).toBeVisible();
        if (path === '/desk/settings/appearance')
          await expect(page.getByRole('radio', { name: 'Scuro', exact: true })).toBeVisible();
        if (path === '/desk/devices') await expect(page.getByRole('region', { name: 'Chi ha accesso' })).toBeVisible();
        if (path === '/desk/calendar')
          await page
            .getByRole('toolbar', { name: 'Vista' })
            .getByRole('button', { name: 'Agenda', exact: true })
            .click();
        const panes = surface.locator('.overflow-y-auto');
        await expect(panes).toHaveCount(
          path === '/desk/settings/appearance' || (path === '/desk/devices' && examples) ? 2 : 1,
        );
        for (const pane of await panes.all()) {
          const geometry = await pane.evaluate((element) => {
            const settingsSection = element.tagName === 'SECTION' && location.pathname.startsWith('/desk/settings/');
            const frame = settingsSection ? element.closest('[data-page-surface]') : element;
            if (!frame) throw new Error('Missing pane clipping frame');
            const style = getComputedStyle(element);
            const clipStyle = getComputedStyle(frame);
            return {
              settingsSection,
              clipRadius: parseFloat(clipStyle.borderTopRightRadius),
              frameClip: clipStyle.clipPath,
              radius: parseFloat(style.borderTopRightRadius),
              clip: style.clipPath,
              left: parseFloat(style.paddingLeft),
              right: parseFloat(style.paddingRight),
              gutter: style.scrollbarGutter,
              width: element.clientWidth,
              scrollWidth: element.scrollWidth,
            };
          });

          expect.soft(geometry.gutter).toBe('stable');
          expect.soft(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width);
          const rem = deskRem(viewport.width);
          expect.soft(geometry.radius).toBe(path === '/desk/calendar' || geometry.settingsSection ? 0 : 1.25 * rem);
          expect
            .soft(geometry.clip)
            .toBe(path === '/desk/calendar' || geometry.settingsSection ? 'none' : `inset(0px round ${1.25 * rem}px)`);
          if (geometry.settingsSection) {
            expect(geometry.clipRadius).toBe(2 * rem);
            expect(geometry.frameClip).toBe('none');
          }
          expect
            .soft(geometry.right)
            .toBe(path === '/desk/devices' || geometry.settingsSection ? 1.5 * rem : 0.5 * rem);
          const widths = await pane.evaluate((element) => {
            const probe = document.createElement('div');
            probe.style.cssText = 'height:1px;flex-shrink:0';
            element.replaceChildren(probe);
            const short = element.clientWidth;
            probe.style.height = '5000px';
            const tall = element.clientWidth;
            element.scrollTop = element.scrollHeight;
            const rect = element.getBoundingClientRect();
            return {
              short,
              tall,
              gutter: Math.round(element.getBoundingClientRect().width) - element.clientWidth,
              overflows: element.scrollHeight > element.clientHeight,
              topCornerOutside: !element.contains(document.elementFromPoint(rect.right - 1, rect.top + 1)),
              bottomCornerOutside: !element.contains(document.elementFromPoint(rect.right - 1, rect.bottom - 1)),
            };
          });
          expect(widths.short).toBe(widths.tall);
          expect(widths.gutter).toBe(0.625 * deskRem(viewport.width));
          expect(widths.overflows).toBe(true);
          expect(widths.topCornerOutside).toBe(path !== '/desk/calendar');
          // Settings reserve space above the dock, so this pane ends inside the frame's rounded corner.
          expect(widths.bottomCornerOutside).toBe(path !== '/desk/calendar' && !geometry.settingsSection);
        }
      }
    },
  );
}

test('top island appears on multi-tab pages, hides on single-tab pages without actions, and keeps tab keyboard navigation', async ({
  page,
}) => {
  await page.goto('/desk/system');
  const tabs = page.getByRole('tablist', { name: 'Sezioni' });
  const systemTab = tabs.getByRole('tab', { name: 'Sistema' });
  const jobsTab = tabs.getByRole('tab', { name: 'Job' });
  const schedulesTab = tabs.getByRole('tab', { name: 'Programmati' });
  await expect(page.locator('[data-page-island]')).toHaveCount(1);
  await expect(systemTab).toHaveAttribute('aria-selected', 'true');
  await systemTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(jobsTab).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(systemTab).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('End');
  await expect(schedulesTab).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Home');
  await expect(systemTab).toHaveAttribute('aria-selected', 'true');

  await page.goto('/desk/settings/appearance');
  await expect(page.locator('[data-page-island]')).toBeHidden();
  const mainTop = await page.locator('main').evaluate((main) => parseFloat(getComputedStyle(main).paddingTop));
  const surface = await page.locator('[data-page-surface]').boundingBox();
  expect(Math.abs(surface!.y - (mainTop + 1.875 * deskRem(page.viewportSize()!.width)))).toBeLessThanOrEqual(1);
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
]) {
  test(`rail spans full height from island top to dock bottom at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto('/desk/system');
    const rail = page.getByRole('navigation', { name: 'Zone' });
    const island = page.locator('[data-page-island]');
    const status = rail.getByRole('status');
    await expect(rail).toBeVisible();
    await expect(island).toBeVisible();
    await expect(status).toBeVisible();
    const rem = deskRem(viewport.width);
    const railBox = await rail.boundingBox();
    const islandBox = await island.boundingBox();
    const statusBox = await status.boundingBox();
    expect(railBox && islandBox && statusBox).toBeTruthy();
    expect(Math.abs(railBox!.y - islandBox!.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(railBox!.y - 2 * rem)).toBeLessThanOrEqual(1);
    const computedTouch = await rail.evaluate((el) => {
      const probe = document.createElement('span');
      probe.style.width = 'var(--spacing-touch)';
      probe.style.position = 'absolute';
      el.append(probe);
      const px = probe.getBoundingClientRect().width;
      probe.remove();
      return px;
    });
    const expectedBottom = viewport.height - (4 * rem - computedTouch / 2 - 0.5 * rem);
    expect(Math.abs(railBox!.y + railBox!.height - expectedBottom)).toBeLessThanOrEqual(1);
    expect(statusBox!.y + statusBox!.height).toBeLessThanOrEqual(railBox!.y + railBox!.height);
    expect(statusBox!.y).toBeGreaterThan(railBox!.y + railBox!.height / 2);
  });
}

test('tabs hidden from the start draw no broken highlight', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '[role="tablist"] { display: none !important; }';
      document.head.append(style);
    });
  });
  await page.goto('/desk/system');
  await expect(page.getByRole('region', { name: 'Questo PC' })).toBeVisible();
  await expect(page.getByRole('tablist', { includeHidden: true })).toHaveCount(1);
  expect(errors.filter((error) => error.includes('<path>'))).toEqual([]);
});
