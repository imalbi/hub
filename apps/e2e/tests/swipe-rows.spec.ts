import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { animationsIn } from './dock.ts';

const PHONE = { width: 375, height: 812 };
const json = { 'content-type': 'application/json' };
const SHOTS_DIR = process.env.HUB_E2E_SHOTS;

async function addNote(pc: APIRequestContext, text: string, forDay: string) {
  await pc.post('/trpc/notes.add', { data: { text, forDay }, headers: json });
}

async function clearNotes(pc: APIRequestContext) {
  const open: Array<{ id: string }> = (await (await pc.get('/trpc/notes.open')).json()).result.data;
  for (const { id } of open) await pc.post('/trpc/notes.remove', { data: { id }, headers: json });
}

async function drag(page: Page, startX: number, startY: number, waypoints: Array<{ x: number; y: number }>, steps = 8) {
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (const point of waypoints) {
    await page.mouse.move(point.x, point.y, { steps });
  }
  await page.mouse.up();
}

async function setThemeForShot(page: Page, theme: 'ink' | 'paper') {
  await page.evaluate((next) => {
    document.documentElement.style.transition = 'none';
    document.documentElement.setAttribute('data-theme', next);
    document.documentElement.setAttribute('data-theme-mode', next === 'paper' ? 'light' : 'dark');
  }, theme);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function rowCenter(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('row has no bounding box');
  return { box, x: box.x + box.width - 40, y: box.y + box.height / 2 };
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(PHONE);
  // Evening local hour so both today and tomorrow cards render on phone Home.
  await page.clock.setFixedTime(new Date(2026, 10, 14, 20, 0));
});

test.afterEach(async ({ pc }) => {
  await clearNotes(pc);
});

test('phone Post-it rows have no visible action button at rest and keep the baseline row height', async ({
  page,
  pc,
}) => {
  await addNote(pc, 'Controllare il contratto', '2026-11-14');
  await addNote(pc, 'Preparare gli appunti', '2026-11-15');
  await page.goto('/desk');

  const todayRow = page.getByRole('group', { name: 'Controllare il contratto' });
  const tomorrowRow = page.getByRole('group', { name: 'Preparare gli appunti' });
  await expect(todayRow).toBeVisible();
  await expect(tomorrowRow).toBeVisible();

  // Baseline PhoneNoteRow height at 375x812 (border-box: text-label + text-caption + py-xs = 52px >= min-h-touch).
  expect((await todayRow.boundingBox())?.height).toBe(52);
  expect((await tomorrowRow.boundingBox())?.height).toBe(52);

  // Owner correction (2026-12-29): no visible "Stacca" button at rest.
  const todayBtn = todayRow.getByRole('button', { name: 'Stacca post-it: Controllare il contratto' });
  await expect(todayBtn).toHaveCount(1);
  const btnBox = await todayBtn.boundingBox();
  expect(btnBox?.width ?? 0).toBeLessThanOrEqual(2);
  expect(btnBox?.height ?? 0).toBeLessThanOrEqual(2);

  if (SHOTS_DIR) {
    await setThemeForShot(page, 'ink');
    await page.screenshot({ path: `${SHOTS_DIR}/postit-ink-375.png` });
    await setThemeForShot(page, 'paper');
    await page.screenshot({ path: `${SHOTS_DIR}/postit-paper-375.png` });
    await page.setViewportSize({ width: 3840, height: 2160 });
    await setThemeForShot(page, 'ink');
    await page.screenshot({ path: `${SHOTS_DIR}/postit-desk-ink-4k.png` });
    await setThemeForShot(page, 'paper');
    await page.screenshot({ path: `${SHOTS_DIR}/postit-desk-paper-4k.png` });
    await page.setViewportSize(PHONE);
    await setThemeForShot(page, 'ink');
  }
});

test.describe('phone Post-it swipe motion', () => {
  test.use({ reducedMotion: 'no-preference' });

  test('full swipe on today and tomorrow detaches once and Annulla restores', async ({ page, pc }) => {
    let calls = 0;
    await page.route('**/trpc/notes.remove*', async (route) => {
      calls += 1;
      await route.continue();
    });
    await addNote(pc, 'Comprare pane fresco', '2026-11-14');
    await addNote(pc, 'Chiamare lo studio', '2026-11-15');
    await page.goto('/desk');

    const todayRow = page.getByRole('group', { name: 'Comprare pane fresco' });
    await expect(todayRow).toBeVisible();
    const { box, x, y } = await rowCenter(todayRow);
    // Past 62% of the row width towards the left.
    await drag(page, x, y, [{ x: x - box.width * 0.72, y }]);

    await expect(todayRow).toHaveCount(0);
    expect(calls).toBe(1);
    const toast = page.locator('[data-toast-region] [data-toast]');
    await expect(toast).toContainText('Post-it staccato');
    await toast.getByRole('button', { name: 'Annulla: Comprare pane fresco' }).click();
    await expect(page.getByRole('group', { name: 'Comprare pane fresco' })).toBeVisible();

    // Tomorrow row works identically.
    const tomorrowRow = page.getByRole('group', { name: 'Chiamare lo studio' });
    const t = await rowCenter(tomorrowRow);
    await drag(page, t.x, t.y, [{ x: t.x - t.box.width * 0.72, y: t.y }]);
    await expect(tomorrowRow).toHaveCount(0);
    expect(calls).toBe(2);
  });

  test('short swipe opens the 76 px box without running, tapping the box removes once', async ({ page, pc }) => {
    let calls = 0;
    await page.route('**/trpc/notes.remove*', async (route) => {
      calls += 1;
      await route.continue();
    });
    await addNote(pc, 'Rivedere il bilancio', '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Rivedere il bilancio' });
    await expect(row).toBeVisible();
    const { x, y } = await rowCenter(row);
    await drag(page, x, y, [{ x: x - 90, y }]);

    await expect(row).toHaveAttribute('data-open', 'true');
    await expect
      .poll(() =>
        row.evaluate((el) => {
          const front = el.children[1];
          return front instanceof HTMLElement ? new DOMMatrix(getComputedStyle(front).transform).m41 : 0;
        }),
      )
      .toBeCloseTo(-76, 0);
    expect(calls).toBe(0);

    if (SHOTS_DIR) {
      await setThemeForShot(page, 'ink');
      await page.screenshot({ path: `${SHOTS_DIR}/postit-open-ink-375.png` });
      await setThemeForShot(page, 'paper');
      await page.screenshot({ path: `${SHOTS_DIR}/postit-open-paper-375.png` });
      await setThemeForShot(page, 'ink');
    }

    // Tapping the revealed 76 px box runs the action once.
    const box = await row.boundingBox();
    if (!box) throw new Error('missing row box');
    await page.mouse.click(box.x + box.width - 38, box.y + box.height / 2);
    await expect(row).toHaveCount(0);
    expect(calls).toBe(1);
  });

  test('dragging past 62% then going back 24 px cancels the action', async ({ page, pc }) => {
    let calls = 0;
    await page.route('**/trpc/notes.remove*', async (route) => {
      calls += 1;
      await route.continue();
    });
    await addNote(pc, 'Verificare ricevute', '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Verificare ricevute' });
    await expect(row).toBeVisible();
    const { box, x, y } = await rowCenter(row);
    const armX = x - box.width * 0.65;
    if (SHOTS_DIR) {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(armX, y, { steps: 8 });
      await page.evaluate(
        () => new Promise((resolve) => setTimeout(() => requestAnimationFrame(() => resolve(undefined)), 180)),
      );
      await page.screenshot({ path: `${SHOTS_DIR}/postit-armed-ink-375.png` });
      await page.mouse.move(armX + 40, y, { steps: 8 });
      await page.mouse.up();
    } else {
      await drag(page, x, y, [
        { x: armX, y },
        { x: armX + 40, y },
      ]);
    }

    await expect(row).toBeVisible();
    expect(calls).toBe(0);
  });

  test('left edge 24 px guard ignores gestures starting near the screen edge', async ({ page, pc }) => {
    let calls = 0;
    await page.route('**/trpc/notes.remove*', async (route) => {
      calls += 1;
      await route.continue();
    });
    await addNote(pc, 'Ordine materiale', '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Ordine materiale' });
    await expect(row).toBeVisible();
    const box = await row.boundingBox();
    if (!box) throw new Error('missing row box');
    await drag(page, 12, box.y + box.height / 2, [{ x: 240, y: box.y + box.height / 2 }]);
    await expect(row).not.toHaveAttribute('data-moving');
    expect(calls).toBe(0);
  });

  test('vertical drag scrolls the page and does not swipe or detach the note', async ({ page, pc }) => {
    let calls = 0;
    await page.route('**/trpc/notes.remove*', async (route) => {
      calls += 1;
      await route.continue();
    });
    for (let i = 0; i < 12; i += 1) await addNote(pc, `Promemoria lungo ${i}`, '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Promemoria lungo 0' });
    await expect(row).toBeVisible();
    const { x, y } = await rowCenter(row);
    const scroller = page.locator('[data-phone-scroller], .overflow-y-auto').first();
    const before = await scroller.evaluate((el) => el.scrollTop);
    await drag(page, x, y, [{ x: x - 6, y: y - 220 }], 10);
    expect(calls).toBe(0);
    await expect(row).not.toHaveAttribute('data-open');
    await expect(row).toBeVisible();
    expect(await scroller.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(before);
  });

  test('keyboard Tab reveals the hidden button and Enter removes the note', async ({ page, pc }) => {
    await addNote(pc, 'Spedire pacco', '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Spedire pacco' });
    await expect(row).toBeVisible();
    const btn = row.getByRole('button', { name: 'Stacca post-it: Spedire pacco' });
    await btn.focus();
    // Simulate keyboard focus visibility via Tab from previous element or direct focus-visible check.
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(btn).toBeFocused();
    const box = await btn.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(30);
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(40);

    await page.keyboard.press('Enter');
    await expect(row).toHaveCount(0);
    await expect(page.locator('[data-toast-region] [data-toast]')).toContainText('Post-it staccato');
  });

  test('failed remove puts the row back, marks it failed, announces it, and shows an error toast', async ({
    page,
    pc,
  }) => {
    await page.route('**/trpc/notes.remove*', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        json: [{ error: { message: 'boom', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } } }],
      }),
    );
    await addNote(pc, 'Aggiornare agenda', '2026-11-14');
    await page.goto('/desk');

    const row = page.getByRole('group', { name: 'Aggiornare agenda' });
    await expect(row).toBeVisible();
    const { box, x, y } = await rowCenter(row);
    await drag(page, x, y, [{ x: x - box.width * 0.72, y }]);

    await expect(row).toHaveAttribute('data-failed', 'true');
    await expect(row).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('Azione non riuscita');
    await expect(row.locator('..').locator('..').getByRole('status')).toContainText('Azione non riuscita');
  });
});

test('reduced motion detaches the note with zero animations and same final state', async ({ page, pc }) => {
  await addNote(pc, 'Chiudere pratiche', '2026-11-14');
  await page.goto('/desk');

  const row = page.getByRole('group', { name: 'Chiudere pratiche' });
  await expect(row).toBeVisible();
  const { box, x, y } = await rowCenter(row);
  await drag(page, x, y, [{ x: x - box.width * 0.72, y }]);

  expect(await animationsIn(page, 'section')).toBe(0);
  await expect(row).toHaveCount(0);
  await expect(page.locator('[data-toast-region] [data-toast]')).toContainText('Post-it staccato');
});
