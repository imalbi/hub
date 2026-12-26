import type { APIRequestContext, Page } from '@playwright/test';
import { answerQueries } from './desktop.ts';
import { expect, test } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';
import { freezePomodoro } from './pomodoro-visual.ts';

// Wednesday 2026-05-06 23:00 local: daily 02:30 is tomorrow, +30m is 23:30 today, and Mon/Wed/Fri 07:00 is Friday.
const BOARD_NOW = new Date(2026, 4, 6, 23, 0, 0);

async function resetSchedules(request: APIRequestContext) {
  const response = await request.post(`${SERVER_URL}/__fake/schedules`, {
    data: { clear: true, autoBackup: false, nowMs: null },
  });
  expect(response.ok()).toBe(true);
}

async function seedBoardSchedules(request: APIRequestContext) {
  const response = await request.post(`${SERVER_URL}/__fake/schedules`, {
    data: { seedBoard: true, nowMs: BOARD_NOW.getTime(), autoBackup: true },
  });
  expect(response.ok()).toBe(true);
}

async function stabilizeForShot(page: Page) {
  await freezePomodoro(page);
  await page.clock.setFixedTime(BOARD_NOW);
  await answerQueries(page, {
    health: { ok: true, uptime: 42 },
    'pomodoro.today': [],
    'agents.localCalls': [],
    'agents.localCallsToday': 0,
  });
}

async function waitPageReady(page: Page) {
  await expect(page.getByRole('status', { name: 'Caricamento' })).toHaveCount(0);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      Array.from(document.images, (img) =>
        img.complete
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              img.addEventListener('load', () => resolve(), { once: true });
              img.addEventListener('error', () => resolve(), { once: true });
            }),
      ),
    );
  });
  await page.mouse.move(0, 0);
}

test.afterAll(async ({ request }) => {
  await resetSchedules(request);
});

test('empty state renders and matches 4K and 1440 baselines', async ({ page, request }) => {
  await resetSchedules(request);
  await stabilizeForShot(page);
  await page.goto('/desk/system?tab=schedules');

  const section = page.getByRole('region', { name: 'Programmati' });
  await expect(section.getByText('Nessun job programmato')).toBeVisible();
  await expect(section.getByRole('button', { name: 'Aggiungi' })).toBeVisible();

  await waitPageReady(page);
  await expect(page).toHaveScreenshot('schedules-empty-1440.png', { animations: 'disabled' });

  await page.setViewportSize({ width: 3840, height: 2160 });
  await expect(page).toHaveScreenshot('schedules-empty-4k.png', { animations: 'disabled' });
});

test('seeded board list shows outcomes without leaking lastMessage and matches 4K and 1440 baselines', async ({
  page,
  request,
}) => {
  await seedBoardSchedules(request);
  await stabilizeForShot(page);
  await page.goto('/desk/system?tab=schedules');

  const list = page.getByRole('region', { name: 'Programmati' });
  await expect(list.getByRole('heading', { name: '4 programmati' })).toBeVisible();
  await expect(list.getByRole('button', { name: /Raccogli offerte/ })).toContainText('Domani alle 02:30');
  await expect(list.getByRole('button', { name: /Raccogli offerte/ })).toContainText('Oggi alle 02:30, fatto');
  await expect(list.getByRole('button', { name: /Controlla posta/ })).toContainText('Alle 23:30');
  await expect(list.getByRole('button', { name: /Controlla posta/ })).toContainText('Saltato: PC spento');
  await expect(list.getByRole('button', { name: /Aggiorna notizie/ })).toContainText('Venerdì alle 07:00');
  await expect(list.getByRole('button', { name: /Aggiorna notizie/ })).toContainText('Non riuscito');
  await expect(list.getByRole('button', { name: /Backup/ })).toContainText('Fisso');
  await expect(list.getByRole('button', { name: /Backup/ })).toContainText('Ogni ora, se manca la copia di oggi');

  await waitPageReady(page);
  await page.setViewportSize({ width: 3840, height: 2160 });
  await expect(page).toHaveScreenshot('schedules-list-4k.png', { animations: 'disabled' });

  await page.setViewportSize({ width: 1440, height: 900 });
  await list.getByRole('button', { name: /Aggiorna notizie/ }).click();
  const editor = page.getByRole('region', { name: 'Modifica programmato' });
  await expect(editor.getByText('Non riuscito venerdì alle 07:00.')).toBeVisible();
  await expect(page.getByText('Remote feed timeout')).toHaveCount(0);

  await page.mouse.move(0, 0);
  await expect(page).toHaveScreenshot('schedules-list-1440.png', { animations: 'disabled' });
});

test('new form enforces min 15 minutes, creates an every-N-minutes schedule, and matches baselines', async ({
  page,
  request,
}) => {
  await seedBoardSchedules(request);
  await stabilizeForShot(page);
  await page.goto('/desk/system?tab=schedules');

  const list = page.getByRole('region', { name: 'Programmati' });
  await list.getByRole('button', { name: 'Aggiungi' }).click();

  const editor = page.getByRole('region', { name: 'Modifica programmato' });
  await expect(editor.getByRole('heading', { name: 'Nuovo programmato' })).toBeVisible();
  await expect(editor.getByText('Almeno 15 minuti.')).toBeVisible();

  await waitPageReady(page);
  await expect(page).toHaveScreenshot('schedules-new-1440.png', { animations: 'disabled' });

  await page.setViewportSize({ width: 3840, height: 2160 });
  await expect(page).toHaveScreenshot('schedules-new-4k.png', { animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 900 });

  // Stepper lowers from 30 by steps of 5 down to the 15-minute floor.
  const decrease = editor.getByRole('button', { name: 'Meno minuti' });
  await decrease.click();
  await decrease.click();
  await decrease.click();
  await expect(decrease).toBeDisabled();

  const actionTrigger = editor.getByRole('button', { name: 'Azione' });
  await actionTrigger.click();
  await expect(actionTrigger).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('option', { name: /Aggiorna brief/ }).click();
  await expect(actionTrigger).toContainText('Aggiorna brief');
  await editor.getByRole('button', { name: 'Crea' }).click();

  await expect(list.getByRole('heading', { name: '5 programmati' })).toBeVisible();
  await expect(list.getByRole('button', { name: /Aggiorna brief/ })).toContainText('Ogni 15 minuti');
});

test('edits and persists a schedule, keeps fixed backup readonly, and deletes a schedule', async ({
  page,
  request,
}) => {
  await seedBoardSchedules(request);
  await page.goto('/desk/system?tab=schedules');

  const list = page.getByRole('region', { name: 'Programmati' });
  const editor = page.getByRole('region', { name: 'Modifica programmato' });

  await list.getByRole('button', { name: /Raccogli offerte/ }).click();
  await editor.getByRole('textbox', { name: 'Ora', exact: true }).fill('04:15');
  await editor.getByRole('button', { name: 'Martedì' }).click();
  await editor.getByRole('switch', { name: 'Attivo' }).click();
  await editor.getByRole('button', { name: 'Salva' }).click();

  await expect(list.getByRole('button', { name: /Raccogli offerte/ })).toContainText('Mar alle 04:15');
  await expect(list.getByRole('button', { name: /Raccogli offerte/ })).toContainText('Spento');

  await page.reload();
  await expect(list.getByRole('button', { name: /Raccogli offerte/ })).toContainText('Mar alle 04:15');
  await expect(list.getByRole('button', { name: /Raccogli offerte/ })).toContainText('Spento');

  await list.getByRole('button', { name: /Backup/ }).click();
  await expect(editor.getByText('Controllo automatico di sistema, non modificabile.')).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Salva' })).toHaveCount(0);
  await expect(editor.getByRole('button', { name: 'Elimina' })).toHaveCount(0);
  await expect(editor.getByRole('switch', { name: 'Attivo' })).toHaveCount(0);

  await list.getByRole('button', { name: /Controlla posta/ }).click();
  await editor.getByRole('button', { name: 'Elimina' }).click();
  await expect(list.getByRole('heading', { name: '3 programmati' })).toBeVisible();
  await expect(list.getByRole('button', { name: /Controlla posta/ })).toHaveCount(0);
});

test.describe('on the phone', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test('an edit waits for its schedule until saved, and never covers a newer one', async ({ page, request }) => {
    await seedBoardSchedules(request);
    await page.goto('/desk/system?tab=schedules');
    const list = page.getByRole('region', { name: 'Programmati' });
    const editor = page.getByRole('region', { name: 'Modifica programmato' });
    const row = list.getByRole('button', { name: /Raccogli offerte/ });
    const time = editor.getByRole('textbox', { name: 'Ora', exact: true });
    const back = page.getByRole('button', { name: 'Indietro' });

    await row.click();
    await time.fill('04:15');
    await back.click();
    await list.getByRole('button', { name: /Controlla posta/ }).click();
    await back.click();
    await row.click();
    await expect(time).toHaveValue('04:15');

    await editor.getByRole('button', { name: 'Salva' }).click();
    await back.click();
    await expect(row).toContainText('04:15');

    // Saved, so no draft is left; a new one gives way when the schedule changes under it.
    await row.click();
    await time.fill('05:00');
    await back.click();
    const other = await page.context().newPage();
    await other.goto('/desk/system?tab=schedules');
    await other.getByRole('button', { name: /Raccogli offerte/ }).click();
    await other.getByRole('textbox', { name: 'Ora', exact: true }).fill('06:30');
    await other.getByRole('button', { name: 'Salva' }).click();
    await expect(row).toContainText('06:30');
    await row.click();
    await expect(time).toHaveValue('06:30');
  });
});
