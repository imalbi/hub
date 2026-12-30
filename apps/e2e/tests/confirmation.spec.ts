import { askDanger, denyElsewhere, requestOf, systemCalls, timeLeft } from './confirmation.ts';
import { dockOf, openPalette, paletteField } from './dock.ts';
import { expect, test, type Page } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';
import { voiceEnabled } from './voice.ts';

const PHONE = { width: 375, height: 812 };
const DESK = { width: 3840, height: 2160 };
const SUSPEND = 'systemctl suspend';
const CONFIRM = 'Tieni premuto per confermare';

const confirmOf = (page: Page) => requestOf(page).getByRole('button', { name: CONFIRM });

async function pressConfirm(page: Page) {
  await confirmOf(page).hover();
  await page.mouse.down();
}

test.describe('phone', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(PHONE);
    await page.goto('/desk');
    await expect(page.getByRole('heading', { level: 1, name: 'Home' })).toBeVisible();
  });

  test('P1: the pill says who asks and what, with no dialog, and the page behind still works', async ({ page, pc }) => {
    await askDanger(pc);
    const request = requestOf(page);
    await expect(request).toBeVisible();
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await expect(request).toContainText('Locale chiede');
    await expect(request.getByText('Sospendi PC', { exact: true })).toBeVisible();
    await expect(request).toContainText(/[12]:\d\d/);

    // The exact action is one tap away, not in the way.
    await expect(request.getByText('system.suspend')).toHaveCount(0);
    const details = request.getByRole('button', { name: 'Cosa esegue' });
    await expect(details).toHaveAttribute('aria-expanded', 'false');
    await details.click();
    await expect(details).toHaveAttribute('aria-expanded', 'true');
    await expect(request.getByText('system.suspend')).toBeVisible();
    await expect(request).toHaveScreenshot('agent-confirmation-phone.png', timeLeft(page));

    const box = await request.boundingBox();
    expect(box?.x).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(PHONE.width);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(PHONE.height);

    // A tap on the page refuses nothing, and the pill still changes page.
    await page.getByRole('heading', { level: 1, name: 'Home' }).click();
    await expect(request).toBeVisible();
    await page.getByRole('button', { name: /^Cambia pagina: / }).click();
    await page.getByRole('dialog').getByRole('link', { name: 'Calendario' }).click();
    await expect(page).toHaveURL(/\/desk\/calendar$/);
    await expect(request).toBeVisible();
    expect(await systemCalls(pc)).not.toContain(SUSPEND);
  });

  test('P1: data is open at once, and long data scrolls inside the pill', async ({ page, pc }) => {
    await askDanger(pc, 'jobs.cancel', { jobId: `invented-${'job-'.repeat(90)}` });
    const request = requestOf(page);
    await expect(request.getByRole('button', { name: 'Cosa esegue' })).toHaveCount(0);
    await expect(request.getByText(/invented-job-/)).toBeVisible();
    await expect(request.getByRole('button', { name: 'Rifiuta' })).toBeInViewport({ ratio: 1 });
    await expect(confirmOf(page)).toBeInViewport({ ratio: 1 });
  });

  test('P2: a short press does nothing, a full hold runs it once', async ({ page, pc }) => {
    await askDanger(pc);
    await pressConfirm(page);
    await page.mouse.up();
    await expect(confirmOf(page)).toBeVisible();
    expect(await systemCalls(pc)).not.toContain(SUSPEND);

    await pressConfirm(page);
    await expect(requestOf(page).getByText('Confermato', { exact: true })).toBeVisible();
    await page.mouse.up();
    expect((await systemCalls(pc)).filter((call) => call === SUSPEND)).toHaveLength(1);
    await expect(requestOf(page)).toHaveCount(0);
  });

  test('P2: Rifiuta takes one tap and runs nothing', async ({ page, pc }) => {
    await askDanger(pc);
    await requestOf(page).getByRole('button', { name: 'Rifiuta' }).click();
    await expect(requestOf(page)).toHaveCount(0);
    expect(await systemCalls(pc)).not.toContain(SUSPEND);
  });

  test('P3: one at a time, the first to expire first; a change under the finger confirms nothing', async ({
    page,
    pc,
  }) => {
    const first = await askDanger(pc, 'system.suspend');
    await askDanger(pc, 'system.reboot');
    const request = requestOf(page);
    await expect(request).toHaveCount(1);
    await expect(request.getByText('Sospendi PC', { exact: true })).toBeVisible();
    await expect(request).toContainText('1 di 2');

    await pressConfirm(page);
    await denyElsewhere(pc, first);
    await expect(request.getByText('Riavvia PC', { exact: true })).toBeVisible();
    // Longer than a whole hold: the finger that is still down must not count for the new request.
    await page.waitForTimeout(1200);
    await page.mouse.up();
    await expect(request.getByText('Riavvia PC', { exact: true })).toBeVisible();
    const calls = await systemCalls(pc);
    expect(calls).not.toContain(SUSPEND);
    expect(calls).not.toContain('systemctl reboot');
  });

  test('P4: a failure is said, stays until closed and is not repeated', async ({ page, pc }) => {
    let tries = 0;
    await page.route('**/trpc/confirmations.confirm*', (route) => {
      tries += 1;
      return route.fulfill({
        status: 500,
        json: [
          { error: { message: 'Broken', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } } },
        ],
      });
    });
    const id = await askDanger(pc);
    await pressConfirm(page);
    const request = requestOf(page);
    await expect(request.getByText('Sospendi PC: non riuscito', { exact: true })).toBeVisible();
    await page.mouse.up();
    await expect(request).toContainText('Non è stato ripetuto.');
    // The real server drops a request that failed; here it is dropped by hand, and the message must outlive it.
    await denyElsewhere(pc, id);
    await expect(request.getByText('Sospendi PC: non riuscito', { exact: true })).toBeVisible();
    await expect(confirmOf(page)).toHaveCount(0);
    await request.getByRole('button', { name: 'Chiudi', exact: true }).click();
    await expect(request).toHaveCount(0);
    expect(tries).toBe(1);
  });
});

test('P4: a request nobody answered says it expired, then goes', async ({ page, pc }) => {
  await page.setViewportSize(PHONE);
  await page.clock.install();
  await page.goto('/desk');
  await askDanger(pc);
  await expect(requestOf(page)).toBeVisible();
  await page.clock.fastForward(121_000);
  await expect(requestOf(page).getByText('Sospendi PC: richiesta scaduta', { exact: true })).toBeVisible();
  await expect(confirmOf(page)).toHaveCount(0);
  await page.clock.fastForward(9_000);
  await expect(requestOf(page)).toHaveCount(0);
  expect(await systemCalls(pc)).not.toContain(SUSPEND);
});

test('on the Inbox tab of the Assistente the request is in the pill, on the chat tab in the chat', async ({
  page,
  pc,
}) => {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  await page.setViewportSize(PHONE);
  await page.goto('/desk/assistant?tab=inbox');
  await askDanger(pc);
  await expect(requestOf(page).getByText('Sospendi PC', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Chat' }).click();
  await expect(requestOf(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: CONFIRM })).toBeVisible();
});

test('a request that arrives while a dialog is open can still be answered', async ({ page, pc }) => {
  await page.setViewportSize(PHONE);
  await page.goto('/desk');
  await page.getByRole('button', { name: /^Cambia pagina: / }).click();
  await expect(page.getByRole('dialog').getByRole('link', { name: 'Calendario' })).toBeVisible();
  await askDanger(pc);
  await requestOf(page).getByRole('button', { name: 'Rifiuta' }).click();
  await expect(requestOf(page)).toHaveCount(0);
  expect(await systemCalls(pc)).not.toContain(SUSPEND);
});

test.describe('dock', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize(DESK);
  });

  test('P6: a hidden dock comes up for the request, then hides again', async ({ page, pc }) => {
    await page.goto('/desk');
    const dock = dockOf(page);
    await dock.getByRole('button', { name: 'Nascondi dock' }).click();
    await askDanger(pc);
    await expect(dock.getByRole('group', { name: 'Richiesta di conferma' })).toBeVisible();
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await requestOf(page).getByRole('button', { name: 'Rifiuta' }).click();
    await expect(requestOf(page)).toHaveCount(0);
    await expect(dock.getByRole('button', { name: /^Apri dock: / })).toBeVisible();
  });

  test('P6: a search being typed keeps its text and its focus', async ({ page, pc }) => {
    await page.goto('/desk');
    const { dock, field } = await openPalette(page);
    await field.fill('blocc');
    await askDanger(pc);
    await expect(dock.getByRole('group', { name: 'Richiesta di conferma' })).toBeVisible();
    await expect(field).toBeFocused();
    await page.keyboard.type('a');
    await expect(paletteField(dock)).toHaveValue('blocca');
    await requestOf(page).getByRole('button', { name: 'Rifiuta' }).click();
    await expect(requestOf(page)).toHaveCount(0);
    await expect(paletteField(dock)).toHaveValue('blocca');
  });

  test('P6: a recording goes on behind the request, with the microphone lit', async ({ page, pc }) => {
    await voiceEnabled(pc, true);
    await pc.post(`${SERVER_URL}/__fake/voice`, { data: { delay: 8000, level: 0 } });
    await page.goto('/desk');
    const dock = dockOf(page);
    await dock.getByRole('button', { name: 'Parla a Hub', exact: true }).click();
    const bar = dock.locator('[data-voice-bar]');
    await expect(bar.getByRole('status')).toHaveText('Ti ascolto');
    await askDanger(pc);
    await expect(dock.getByRole('group', { name: 'Richiesta di conferma' })).toBeVisible();
    await expect(bar).toHaveCount(0);
    const state = await (await pc.get('/trpc/voice.state')).json();
    expect(JSON.stringify(state)).toContain('capturing');
    await requestOf(page).getByRole('button', { name: 'Rifiuta' }).click();
    await expect(bar.getByRole('status')).toHaveText('Ti ascolto');
    await bar.getByRole('button', { name: 'Annulla', exact: true }).click();
  });

  test('P7: by keyboard alone: announced, focus not taken, Escape refuses nothing, Space held confirms', async ({
    page,
    pc,
  }) => {
    await page.goto('/desk');
    const search = dockOf(page).getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' });
    await search.focus();
    await askDanger(pc);
    const request = requestOf(page);
    await expect(request).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Locale chiede: Sospendi PC' })).toHaveCount(1);
    await expect(search).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(request).toBeVisible();

    for (let steps = 0; steps < 30; steps += 1) {
      if (await confirmOf(page).evaluate((node) => node === document.activeElement)) break;
      await page.keyboard.press('Tab');
    }
    await expect(confirmOf(page)).toBeFocused();
    await page.keyboard.down('Space');
    await expect(request.getByText('Confermato', { exact: true })).toBeVisible();
    await page.keyboard.up('Space');
    expect((await systemCalls(pc)).filter((call) => call === SUSPEND)).toHaveLength(1);
  });
});
