import { expect, test } from './fixtures.ts';
import { answerQueries } from './desktop.ts';

test('selected day opens existing post-its, exact-day capture and only its stored Brief', async ({
  page,
  pc,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.clock.install({ time: new Date(2026, 10, 27, 10) });
  const added = await pc.post('/trpc/notes.add', {
    data: {
      text: 'Nota del giorno passato',
      forDay: '2026-11-15',
      about: { source: 'deleted-source', id: 'gone', title: 'Titolo conservato' },
    },
  });
  expect(added.ok()).toBe(true);
  await answerQueries(page, {
    'brief.latest': {
      day: '2026-11-15',
      status: 'ready',
      generatedAt: 1,
      lastCursorAt: null,
      bullets: ['Brief conservato'],
      counts: { calendar: 0, notes: 1 },
    },
  });
  try {
    await page.goto('/desk/calendar');
    await page.getByRole('button', { name: 'domenica 15 novembre', exact: true }).click({ position: { x: 20, y: 6 } });
    const day = page.getByRole('complementary', { name: 'domenica 15 novembre' });
    await expect(day.getByRole('button', { name: 'Modifica post-it: Nota del giorno passato' })).toBeVisible();
    await expect(day.getByText('Titolo conservato')).toBeVisible();
    await expect(day.getByRole('link', { name: 'Titolo conservato' })).toHaveCount(0);
    await day.getByText('Brief', { exact: true }).click();
    await expect(day.getByText('Brief conservato')).toBeVisible();
    await day.getByRole('button', { name: 'Aggiungi', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Nuovo post-it' });
    await dialog.getByRole('textbox', { name: 'Testo del post-it' }).fill('Stesso giorno');
    await dialog.getByRole('textbox', { name: 'Testo del post-it' }).press('Enter');
    await expect(day.getByRole('button', { name: 'Modifica post-it: Stesso giorno' })).toBeVisible();
    const saved = await pc.get('/trpc/notes.open');
    const savedBody = await saved.json();
    expect(savedBody.result.data.find((note: { text: string }) => note.text === 'Stesso giorno').about).toBeNull();
    await day.getByRole('button', { name: 'Aggiungi post-it al Brief' }).click();
    await dialog.getByRole('textbox', { name: 'Testo del post-it' }).fill('Riferimento Brief');
    await dialog.getByRole('textbox', { name: 'Testo del post-it' }).press('Enter');
    await expect(day.getByRole('link', { name: 'Brief', exact: true })).toHaveAttribute(
      'href',
      '/desk/calendar?day=2026-11-15',
    );
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 1920, height: 1080 },
      { width: 3840, height: 2160 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(day.getByRole('button', { name: 'Aggiungi', exact: true })).toBeVisible();
      const panelBounds = await day.boundingBox();
      expect(panelBounds?.x).toBeGreaterThan(0);
      expect((panelBounds?.x ?? 0) + (panelBounds?.width ?? 0)).toBeLessThanOrEqual(viewport.width);
      await day.getByText('Brief conservato').scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath(`day-${viewport.width}.png`) });
    }
    await page.goto('/desk/calendar?day=2026-11-15');
    await expect(day.getByRole('button', { name: 'Modifica post-it: Riferimento Brief' })).toBeVisible();
    await page.getByRole('button', { name: 'lunedì 16 novembre', exact: true }).click({ position: { x: 20, y: 6 } });
    const next = page.getByRole('complementary', { name: 'lunedì 16 novembre' });
    await expect(next.getByText('Brief', { exact: true })).toHaveCount(0);
    await expect(next.getByText('Stesso giorno')).toHaveCount(0);
  } finally {
    const open = await pc.get('/trpc/notes.open');
    const body = await open.json();
    for (const note of body.result.data.filter((note: { text: string }) =>
      ['Stesso giorno', 'Nota del giorno passato', 'Riferimento Brief'].includes(note.text),
    ))
      await pc.post('/trpc/notes.remove', { data: { id: note.id } });
  }
});
