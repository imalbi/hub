import { dockOf } from './dock.ts';
import { expect, test, type APIRequestContext, type Page } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';

test.use({ cleanServer: true });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

async function createNote(pc: APIRequestContext, text: string): Promise<string> {
  const res = await pc.post('/trpc/notes.add', {
    data: { text },
    headers: { 'content-type': 'application/json' },
  });
  expect(res.ok()).toBe(true);
  const body: unknown = await res.json();
  if (
    !isRecord(body) ||
    !isRecord(body.result) ||
    !isRecord(body.result.data) ||
    typeof body.result.data.id !== 'string'
  ) {
    throw new Error('Unexpected notes.add response');
  }
  return body.result.data.id;
}

async function openNoteTexts(pc: APIRequestContext): Promise<string[]> {
  const res = await pc.get('/trpc/notes.open');
  expect(res.ok()).toBe(true);
  const body: unknown = await res.json();
  if (!isRecord(body) || !isRecord(body.result) || !Array.isArray(body.result.data)) return [];
  return body.result.data.flatMap((row) => (isRecord(row) && typeof row.text === 'string' ? [row.text] : []));
}

async function seedInbox(pc: APIRequestContext, items: Array<Record<string, unknown>>) {
  const clearRes = await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'clear' } });
  expect(clearRes.ok()).toBe(true);
  const res = await pc.post(`${SERVER_URL}/__fake/inbox`, { data: { mode: 'seed', items } });
  expect(res.ok()).toBe(true);
}

async function setTheme(page: Page, theme: 'ink' | 'paper') {
  await page.evaluate((next) => {
    window.localStorage.setItem('hub.theme', next);
    document.documentElement.setAttribute('data-theme', next);
  }, theme);
}

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

async function measurePillTouchRect(locator: ReturnType<Page['getByRole']>): Promise<{
  visual: Rect;
  touch: Rect;
}> {
  return locator.evaluate((node) => {
    const r = node.getBoundingClientRect();
    const after = getComputedStyle(node, '::after');
    const parse = (value: string) => {
      const n = Number.parseFloat(value);
      return Number.isFinite(n) ? n : 0;
    };
    const topExt = after.content !== 'none' ? -parse(after.top) : 0;
    const bottomExt = after.content !== 'none' ? -parse(after.bottom) : 0;
    const leftExt = after.content !== 'none' ? -parse(after.left) : 0;
    const rightExt = after.content !== 'none' ? -parse(after.right) : 0;
    return {
      visual: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      touch: {
        left: r.left - leftExt,
        top: r.top - topExt,
        right: r.right + rightExt,
        bottom: r.bottom + bottomExt,
        width: r.width + leftExt + rightExt,
        height: r.height + topExt + bottomExt,
      },
    };
  });
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return overlapX > 0.5 && overlapY > 0.5;
}

test('desk drawer: answers from the list, drops unread by one, hides non-undoable reply, matches thread outcome', async ({
  page,
  pc,
}) => {
  const noteText = 'Chiamare lo studio dentistico';
  const noteId = await createNote(pc, noteText);
  const base = Date.now() - 60_000;
  await seedInbox(pc, [
    {
      writer: 'notes',
      title: 'Promemoria precedente',
      summary: 'Nota di ieri da tenere.',
      createdAtMs: base - 10_000,
    },
    {
      writer: 'notes',
      title: 'Proposta nota',
      summary: 'Staccare il post-it "Chiamare lo studio dentistico" dalla bacheca?',
      source: 'Post-it, 11:40',
      createdAtMs: base,
      replies: [
        {
          label: 'Stacca nota',
          action: 'notes.remove',
          input: { id: noteId },
          primary: true,
          outcome: 'Post-it staccato',
          undoAction: 'notes.restore',
          undoInput: { id: noteId },
        },
        {
          label: 'Apri bacheca',
          link: '/desk/notes',
        },
      ],
    },
    {
      writer: 'calendar',
      title: 'Revisione progetto',
      summary: 'Incontro domani alle 10:00.',
      createdAtMs: base - 20_000,
      replies: [
        {
          label: 'Prepara',
          action: 'calendar.list',
          input: {},
          link: '/desk/calendar',
        },
      ],
    },
  ]);

  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.goto('/desk');
  const dock = dockOf(page);
  await dock.getByRole('button', { name: 'Assistente, 3 da leggere', exact: true }).click();

  const panel = page.getByRole('complementary', { name: 'Assistente' });
  const inboxTab = panel.getByRole('tab', { name: /Inbox/ });
  await expect(inboxTab).toContainText('3');
  await inboxTab.click();

  // "Prepara" has an action without undoAction, so it must not appear in the list row.
  await expect(panel.getByRole('button', { name: 'Prepara' })).toHaveCount(0);
  await expect(panel.getByRole('link', { name: 'Prepara' })).toHaveCount(0);

  const openNotesBtn = panel.getByRole('button', {
    name: /Post-it, Staccare il post-it/,
  });
  const replyBtn = panel.getByRole('button', { name: 'Stacca nota', exact: true });
  await expect(openNotesBtn).toBeVisible();
  await expect(replyBtn).toBeVisible();

  // Open button and pills must be siblings, never nested.
  const nested = await replyBtn.evaluate(
    (el) => el.closest('button') !== el || el.parentElement?.closest('button') !== null,
  );
  expect(nested).toBe(false);

  const shotsDir = process.env.HUB_E2E_SHOTS;
  if (shotsDir) {
    await setTheme(page, 'ink');
    await page.screenshot({ path: `${shotsDir}/desk-drawer-dark.png` });
    await setTheme(page, 'paper');
    await page.screenshot({ path: `${shotsDir}/desk-drawer-light.png` });
    await setTheme(page, 'ink');
  }

  await replyBtn.click();

  // Outcome and Annulla stay visible in place; unread count drops from 3 to 2 (notes badge from 2 to 1).
  await expect(panel.getByText(/^Post-it staccato alle /)).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Annulla', exact: true })).toBeVisible();
  await expect(inboxTab).toContainText('2');
  await expect(openNotesBtn.getByLabel('1 non letto')).toBeVisible();
  expect(await openNoteTexts(pc)).not.toContain(noteText);

  // Opening the thread shows the same outcome and Annulla button.
  await openNotesBtn.click();
  const threadLayer = panel.locator('[data-inbox-layer="thread"]');
  const listLayer = panel.locator('[data-inbox-layer="list"]');
  await expect(threadLayer.getByRole('button', { name: "Torna all'inbox", exact: true })).toBeVisible();
  await expect(threadLayer.getByText(/^Post-it staccato alle /)).toBeVisible();
  await expect(threadLayer.getByRole('button', { name: 'Annulla', exact: true })).toBeVisible();

  // Plan 299 A keeps the list mounted: returning preserves inline Annulla on the resolved row.
  await threadLayer.getByRole('button', { name: "Torna all'inbox", exact: true }).click();
  await expect(listLayer.getByRole('button', { name: 'Annulla', exact: true })).toBeVisible();
});

test('desk assistant page: answers, undoes, and shows failure from the list', async ({ page, pc }) => {
  const noteText = 'Comprare quaderno blu';
  const noteId = await createNote(pc, noteText);
  await seedInbox(pc, [
    {
      writer: 'notes',
      title: 'Proposta post-it',
      summary: 'Staccare "Comprare quaderno blu"?',
      replies: [
        {
          label: 'Stacca nota',
          action: 'notes.remove',
          input: { id: noteId },
          primary: true,
          outcome: 'Post-it staccato',
          undoAction: 'notes.restore',
          undoInput: { id: noteId },
        },
      ],
    },
  ]);

  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.goto('/desk/assistant?tab=inbox');
  const inboxTab = page.getByRole('tab', { name: /Inbox/ });
  await expect(inboxTab).toContainText('1');

  const shotsDir = process.env.HUB_E2E_SHOTS;
  if (shotsDir) {
    await setTheme(page, 'ink');
    await page.screenshot({ path: `${shotsDir}/desk-page-dark.png` });
    await setTheme(page, 'paper');
    await page.screenshot({ path: `${shotsDir}/desk-page-light.png` });
    await setTheme(page, 'ink');
  }

  await page.getByRole('button', { name: 'Stacca nota', exact: true }).click();
  await expect(page.getByText(/^Post-it staccato alle /)).toBeVisible();
  await expect(inboxTab).not.toContainText('1');
  expect(await openNoteTexts(pc)).not.toContain(noteText);

  await page.getByRole('button', { name: 'Annulla', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stacca nota', exact: true })).toBeVisible();
  expect(await openNoteTexts(pc)).toContain(noteText);

  // Failure path: reply targeting a missing note id keeps the pills and displays an alert.
  await seedInbox(pc, [
    {
      writer: 'notes',
      title: 'Proposta scaduta',
      summary: 'Nota rimossa altrove.',
      replies: [
        {
          label: 'Stacca nota',
          action: 'notes.remove',
          input: { id: 'missing-note-id-298b' },
          primary: true,
          outcome: 'Post-it staccato',
          undoAction: 'notes.restore',
          undoInput: { id: 'missing-note-id-298b' },
        },
      ],
    },
  ]);

  await expect(page.getByText('Nota rimossa altrove.')).toBeVisible();
  await page.getByRole('button', { name: 'Stacca nota', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Impossibile eseguire questa risposta.');
  await expect(page.getByRole('button', { name: 'Stacca nota', exact: true })).toBeVisible();
  await expect(inboxTab).toContainText('1');
});

test('a reply with both link and action opens the link and runs the action from the list', async ({
  context,
  page,
  pc,
}) => {
  const noteText = 'Verifica bozza relazione';
  const noteId = await createNote(pc, noteText);
  await seedInbox(pc, [
    {
      writer: 'notes',
      title: 'Apri e stacca',
      summary: 'Vuoi aprire la pagina e staccare il post-it?',
      replies: [
        {
          label: 'Apri e stacca',
          link: '/desk',
          action: 'notes.remove',
          input: { id: noteId },
          primary: true,
          outcome: 'Post-it staccato',
          undoAction: 'notes.restore',
          undoInput: { id: noteId },
        },
      ],
    },
  ]);

  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/desk/assistant?tab=inbox');

  const linkPill = page.getByRole('link', { name: 'Apri e stacca', exact: true });
  await expect(linkPill).toBeVisible();

  const popupPromise = context.waitForEvent('page');
  await linkPill.click();
  const popup = await popupPromise;
  await popup.close();

  await expect(page.getByText(/^Post-it staccato alle /)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Annulla', exact: true })).toBeVisible();
  expect(await openNoteTexts(pc)).not.toContain(noteText);
});

test('phone: pill is 2rem tall with 44px non-overlapping touch areas, wraps 3 lines, and keeps keyboard focus', async ({
  page,
  pc,
}) => {
  const noteText = 'Preparare presentazione di lunedì';
  const noteId = await createNote(pc, noteText);
  const longSummary =
    'Studio Ventuno propone il colloquio tecnico giovedì 14 gennaio alle 15:30 con conferma richiesta entro domani mattina.';
  const base = Date.now() - 30_000;
  await seedInbox(pc, [
    {
      writer: 'notes',
      title: 'Proposta colloquio',
      summary: longSummary,
      createdAtMs: base,
      replies: [
        {
          label: 'Segna colloquio',
          action: 'notes.remove',
          input: { id: noteId },
          primary: true,
          outcome: 'Colloquio segnato',
          undoAction: 'notes.restore',
          undoInput: { id: noteId },
        },
        {
          label: 'Ignora proposta',
          action: 'notes.remove',
          input: { id: noteId },
          outcome: 'Ignorata',
          undoAction: 'notes.restore',
          undoInput: { id: noteId },
        },
        {
          label: 'Apri pagina',
          link: '/desk/notes',
        },
      ],
    },
    {
      writer: 'calendar',
      title: 'Agenda mattina',
      summary: 'Due riunioni in programma.',
      createdAtMs: base - 10_000,
      replies: [
        {
          label: 'Prepara',
          action: 'calendar.list',
          input: {},
          link: '/desk/calendar',
        },
      ],
    },
  ]);

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/desk/assistant?tab=inbox');

  const firstPill = page.getByRole('button', { name: 'Segna colloquio', exact: true });
  const secondPill = page.getByRole('button', { name: 'Ignora proposta', exact: true });
  const thirdPill = page.getByRole('link', { name: 'Apri pagina', exact: true });
  const openFirst = page.getByRole('button', { name: /Post-it, Studio Ventuno/ });
  const openSecond = page.getByRole('button', { name: /Calendario, Due riunioni/ });

  await expect(firstPill).toBeVisible();
  await expect(secondPill).toBeVisible();
  await expect(thirdPill).toBeVisible();
  await expect(page.getByRole('button', { name: 'Prepara' })).toHaveCount(0);

  // Measure visual pill height (2rem = 32px) and ::after touch area (44px).
  const m1 = await measurePillTouchRect(firstPill);
  const m2 = await measurePillTouchRect(secondPill);
  const m3 = await measurePillTouchRect(thirdPill);
  expect(Math.abs(m1.visual.height - 32)).toBeLessThanOrEqual(1);
  expect(Math.abs(m1.touch.height - 44)).toBeLessThanOrEqual(1);
  expect(Math.abs(m2.visual.height - 32)).toBeLessThanOrEqual(1);
  expect(Math.abs(m2.touch.height - 44)).toBeLessThanOrEqual(1);
  expect(Math.abs(m3.visual.height - 32)).toBeLessThanOrEqual(1);
  expect(Math.abs(m3.touch.height - 44)).toBeLessThanOrEqual(1);

  const openFirstBox = (await openFirst.boundingBox())!;
  const openSecondBox = (await openSecond.boundingBox())!;
  const openFirstRect: Rect = {
    left: openFirstBox.x,
    top: openFirstBox.y,
    right: openFirstBox.x + openFirstBox.width,
    bottom: openFirstBox.y + openFirstBox.height,
    width: openFirstBox.width,
    height: openFirstBox.height,
  };
  const openSecondRect: Rect = {
    left: openSecondBox.x,
    top: openSecondBox.y,
    right: openSecondBox.x + openSecondBox.width,
    bottom: openSecondBox.y + openSecondBox.height,
    width: openSecondBox.width,
    height: openSecondBox.height,
  };

  // No touch area overlaps a neighbour pill or either row's open button.
  expect(rectsOverlap(m1.touch, m2.touch)).toBe(false);
  expect(rectsOverlap(m1.touch, m3.touch)).toBe(false);
  expect(rectsOverlap(m2.touch, m3.touch)).toBe(false);
  for (const m of [m1, m2, m3]) {
    expect(rectsOverlap(m.touch, openFirstRect)).toBe(false);
    expect(rectsOverlap(m.touch, openSecondRect)).toBe(false);
  }

  // Row text wraps cleanly instead of clipping on a single line.
  const lineClamp = await openFirst.locator('.inbox-tx').evaluate((el) => {
    const s = getComputedStyle(el);
    return { whiteSpace: s.whiteSpace, clamp: s.webkitLineClamp };
  });
  expect(lineClamp.whiteSpace).toBe('normal');
  expect(lineClamp.clamp).toBe('3');

  const shotsDir = process.env.HUB_E2E_SHOTS;
  if (shotsDir) {
    await setTheme(page, 'ink');
    await page.screenshot({ path: `${shotsDir}/phone-before-dark.png` });
    await setTheme(page, 'paper');
    await page.screenshot({ path: `${shotsDir}/phone-before-light.png` });
    await setTheme(page, 'ink');
  }

  // Keyboard activation moves focus to Annulla, then back to the first pill on Undo.
  await firstPill.focus();
  await page.keyboard.press('Enter');
  const undoBtn = page.getByRole('button', { name: 'Annulla', exact: true });
  await expect(page.getByText(/^Colloquio segnato alle /)).toBeVisible();
  await expect(undoBtn).toBeFocused();

  const undoMetrics = await measurePillTouchRect(undoBtn);
  expect(Math.abs(undoMetrics.visual.height - 32)).toBeLessThanOrEqual(1);
  expect(Math.abs(undoMetrics.touch.height - 44)).toBeLessThanOrEqual(1);
  expect(rectsOverlap(undoMetrics.touch, openFirstRect)).toBe(false);
  expect(rectsOverlap(undoMetrics.touch, openSecondRect)).toBe(false);

  if (shotsDir) {
    await setTheme(page, 'ink');
    await page.screenshot({ path: `${shotsDir}/phone-after-dark.png` });
    await setTheme(page, 'paper');
    await page.screenshot({ path: `${shotsDir}/phone-after-light.png` });
    await setTheme(page, 'ink');
  }

  await page.keyboard.press('Enter');
  await expect(firstPill).toBeVisible();
  await expect(firstPill).toBeFocused();
  expect(await openNoteTexts(pc)).toContain(noteText);
});
