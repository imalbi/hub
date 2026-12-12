import { answerQueries } from './desktop.ts';
import { expect, test } from '@playwright/test';
import { dockOf } from './dock.ts';
import { freezePomodoro } from './pomodoro-visual.ts';

// The rail trigger opens the palette at a viewport-relative position.
test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 3840, height: 2160 });
  await freezePomodoro(page);
  await page.clock.setFixedTime(new Date('2026-11-04T12:00:00Z'));
  await answerQueries(page, {
    health: { ok: true, uptime: 42 },
    'pomodoro.today': [],
    // Other specs issue local agent actions in this same fake process.
    'agents.localCalls': [],
    'agents.localCallsToday': 0,
    // The access widget is visible behind the palette at 4K; pairing dates must not follow the test run's day.
    'devices.list': [
      {
        id: 1,
        name: 'iPhone',
        scope: 'deck',
        createdAt: Date.parse('2026-11-04T12:00:00Z'),
        lastSeenAt: Date.parse('2026-11-04T12:00:00Z'),
        lastSeenIp: '192.0.2.10',
        expiresAt: Date.parse('2027-02-02T12:00:00Z'),
      },
    ],
  });
  await page.goto('/desk');
  await expect(page.getByRole('button', { name: 'Avvia', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Panoramica', exact: true })).toBeVisible();
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page.keyboard.press('Control+k');
  await expect(dockOf(page).getByRole('combobox', { name: 'Chiedi o esegui' })).toBeVisible();
});

test('the palette on the 4K desk matches the baseline', async ({ page }) => {
  const dock = dockOf(page);
  await dock.getByRole('combobox', { name: 'Chiedi o esegui' }).fill('Pomodoro');
  await expect(dock.getByRole('option', { name: /Avvia Pomodoro/ })).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(page).toHaveScreenshot('desk-palette-4k.png', { animations: 'disabled' });
});

test('the palette on a 1920x1080 desk matches the baseline', async ({ page }) => {
  const dock = dockOf(page);
  const field = dock.getByRole('combobox', { name: 'Chiedi o esegui' });
  await page.keyboard.press('Escape');
  await expect(field).not.toBeVisible();
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.keyboard.press('Control+k');
  await expect(field).toBeVisible();
  await field.fill('Pomodoro');
  await expect(dock.getByRole('option', { name: /Avvia Pomodoro/ })).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(page).toHaveScreenshot('desk-palette.png', { animations: 'disabled' });
});

test('the generated input form matches the baseline', async ({ page }) => {
  const dock = dockOf(page);
  await dock.getByRole('combobox', { name: 'Chiedi o esegui' }).fill('Seleziona uscita audio');
  await expect(dock.getByRole('option', { name: /Seleziona uscita audio/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(dock.getByLabel('label', { exact: true })).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(dock).toHaveScreenshot('palette-input.png', { animations: 'disabled' });
});

test('the danger confirmation matches the baseline', async ({ page }) => {
  const dock = dockOf(page);
  await dock.getByRole('combobox', { name: 'Chiedi o esegui' }).fill('Spegni PC');
  await expect(dock.getByRole('option', { name: /Spegni PC/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(dock.getByRole('button', { name: 'Tieni premuto per Spegni PC' })).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(dock).toHaveScreenshot('palette-danger.png', { animations: 'disabled' });
});

test('settled palette bounds are identical when opened immediately and after the desk settles', async ({ page }) => {
  const dock = dockOf(page);
  const field = dock.getByRole('combobox', { name: 'Chiedi o esegui' });
  const panel = dock.locator('> div').first();
  const bounds = [];
  for (const delay of [0, 1500]) {
    await page.keyboard.press('Escape');
    await expect(field).not.toBeVisible();
    await page.goto('/desk');
    await expect(page.getByRole('heading', { name: 'Panoramica', exact: true })).toBeVisible();
    // Different opening times are the stimulus, never a substitute for waiting for the actual transition.
    if (delay) await page.waitForTimeout(delay);
    await page.keyboard.press('Control+k');
    await expect(field).toBeVisible();
    await field.fill('Pomodoro');
    await expect(dock.getByRole('option', { name: /Avvia Pomodoro/ })).toBeVisible();
    // "Avvia Pomodoro" is also in the unfiltered list (a 669 px panel instead of 237 was seen under load):
    // measure only once the filter has dropped the rows that do not match.
    await expect(dock.getByRole('option', { name: /Spegni PC/ })).toHaveCount(0);
    await expect
      .poll(() =>
        panel.evaluate(
          (element) =>
            element
              .getAnimations({ subtree: true })
              .filter(
                (animation) =>
                  animation.playState === 'running' && animation.effect?.getComputedTiming().iterations !== Infinity,
              ).length,
        ),
      )
      .toBe(0);
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    // Under load the poll above can pass before the height transition starts: settled means two equal reads in a row.
    let last = JSON.stringify(await panel.boundingBox());
    await expect
      .poll(
        async () => {
          const next = JSON.stringify(await panel.boundingBox());
          const same = next === last;
          last = next;
          return same;
        },
        { intervals: [250] },
      )
      .toBe(true);
    bounds.push(await panel.boundingBox());
  }
  expect(bounds[0]).not.toBeNull();
  expect(bounds[1]).toEqual(bounds[0]);
});
