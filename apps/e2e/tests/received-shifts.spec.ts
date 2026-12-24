import { dockOf, settled } from './dock.ts';
import { expect, test, type APIRequestContext, type Page } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';
import { proposalCard } from './proposal.ts';

// Each test starts from a known calendar and leaves nothing: Nives has a usual weekly shift, the owner nothing.
test.use({ cleanServer: true });

const json = { 'content-type': 'application/json' };
const ONE = 'Nives: il 31 lavoro dalle 8 alle 15';
const WEEK =
  'Nives: settimana del 4, lunedì e martedì 8-14, mercoledì riposo, giovedì 8-15, venerdì 15-19, sabato 9-13';

// HUB_E2E_SHOTS=<dir> keeps the screenshots for the side-by-side check with the approved board.
async function shot(page: Page, name: string) {
  await settled(page);
  if (process.env.HUB_E2E_SHOTS) await page.screenshot({ path: `${process.env.HUB_E2E_SHOTS}/${name}.png` });
}

async function start(pc: APIRequestContext) {
  await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
  const morning = [1, 2, 4].map((weekday) => ({ weekday, start: '10:00', end: '13:00' }));
  const series = await pc.post('/trpc/calendar.addSeries', {
    data: {
      title: 'Turno',
      kind: 'shift',
      person: 'Nives',
      days: [...morning, { weekday: 3, start: '15:00', end: '19:00' }, { weekday: 5, start: '15:00', end: '19:00' }],
      fromDay: '2026-12-14',
      untilDay: null,
    },
    headers: json,
  });
  expect(series.ok()).toBe(true);
}

async function shifts(pc: APIRequestContext, from: string, to = from): Promise<string[]> {
  const input = encodeURIComponent(JSON.stringify({ from, to, who: 'all' }));
  const res = await pc.get(`/trpc/calendar.range?input=${input}`);
  expect(res.ok()).toBe(true);
  const events: Array<{ day: string; start: string; end: string }> = (await res.json()).result.data;
  return events.map(({ day, start: begins, end }) => `${day} ${begins}-${end}`);
}

async function send(page: Page, text: string) {
  await page.goto('/desk/assistant?tab=inbox&writer=calendar');
  await page.getByRole('textbox').fill(text);
  await page.getByRole('button', { name: 'Invia' }).click();
}

test('270: a pasted message replaces the usual shift of that day only, on the phone', async ({ page, pc }) => {
  await start(pc);
  await page.setViewportSize({ width: 375, height: 812 });
  await send(page, ONE);
  const card = proposalCard(page, 'Turno di Nives');
  await expect(page.getByText('controlla e tocca Salva.')).toBeVisible();
  await expect(card.getByText('giovedì 31 dicembre')).toBeVisible();
  await expect(card.getByRole('definition')).toHaveText(['08:00 - 15:00', '10:00 - 13:00']);
  await expect(card.getByRole('term')).toHaveText(['Nuovo', 'Va via']);
  await shot(page, 'giorno');

  await card.getByRole('button', { name: 'Tieni entrambi' }).click();
  await expect(card.getByRole('term')).toHaveText(['Nuovo', 'Resta']);
  await shot(page, 'entrambi');
  await card.getByRole('button', { name: 'Sostituisci' }).click();

  // Modifica comes back to the card, which looks again at what the new day has.
  await card.getByRole('button', { name: 'Modifica', exact: true }).click();
  await card.getByLabel('Fino alle').fill('');
  await card.getByRole('button', { name: 'Fatto', exact: true }).click();
  await expect(card.getByRole('alert')).toHaveText('Controlla il giorno e gli orari.');
  await card.getByLabel('Fino alle').fill('16:00');
  await shot(page, 'modifica');
  await card.getByRole('button', { name: 'Fatto', exact: true }).click();
  await expect(card.getByRole('definition')).toHaveText(['08:00 - 16:00', '10:00 - 13:00']);

  expect(await shifts(pc, '2026-12-31')).toEqual(['2026-12-31 10:00-13:00']);
  await card.getByRole('button', { name: 'Salva', exact: true }).click();
  await expect(page.getByRole('group', { name: 'Salvato: Nives: gio 31 dicembre, 08:00 - 16:00' })).toBeVisible();
  await shot(page, 'salvato');
  expect(await shifts(pc, '2026-12-31')).toEqual(['2026-12-31 08:00-16:00']);
  expect(await shifts(pc, '2026-12-24')).toEqual(['2026-12-24 10:00-13:00']);
});

test('270: a week in one card: a day taken out stays as it was, a refusal saves nothing', async ({ page, pc }) => {
  await start(pc);
  await page.setViewportSize({ width: 375, height: 812 });
  await send(page, WEEK);
  const card = proposalCard(page, 'Turni di Nives');
  await expect(card.getByText('da lunedì 4 a sabato 9 gennaio')).toBeVisible();
  await expect(card.getByRole('listitem')).toHaveText([
    /lun 4.*08:00 - 14:00.*va via 10:00 - 13:00/,
    /mar 5.*08:00 - 14:00.*va via 10:00 - 13:00/,
    /mer 6.*Riposo.*va via 15:00 - 19:00/,
    /gio 7.*08:00 - 15:00.*va via 10:00 - 13:00/,
    /ven 8.*15:00 - 19:00.*già in calendario/,
    /sab 9.*09:00 - 13:00.*nessun turno quel giorno/,
  ]);
  // The chat ends on the card: its buttons are above the message field without scrolling.
  const saveBox = await card.getByRole('button', { name: 'Salva 5 giorni' }).boundingBox();
  const fieldBox = await page.getByRole('textbox').boundingBox();
  expect((saveBox?.y ?? 0) + (saveBox?.height ?? 0)).toBeLessThan(fieldBox?.y ?? 0);
  await shot(page, 'settimana');
  await card.getByRole('checkbox', { name: 'Salva mar 5' }).uncheck();
  await expect(card.getByText('non salvato, resta 10:00 - 13:00')).toBeVisible();
  await shot(page, 'tolto');

  const before = await shifts(pc, '2027-01-04', '2027-01-09');
  await page.route('**/trpc/confirmations.confirm*', (route) => {
    const refused = { error: { message: 'Refused', code: -32600, data: { code: 'BAD_REQUEST', httpStatus: 400 } } };
    const batch = new URL(route.request().url()).searchParams.has('batch');
    return route.fulfill({ status: 400, json: batch ? [refused] : refused });
  });
  await card.getByRole('button', { name: 'Salva 4 giorni' }).click();
  await expect(card.getByRole('alert')).toHaveText('Non ho salvato niente, il calendario è come prima. Riprova.');
  // The error makes the card taller: the button to try again must stay above the message field.
  await expect
    .poll(async () => {
      const again = await card.getByRole('button', { name: 'Salva 4 giorni' }).boundingBox();
      return (again?.y ?? Infinity) + (again?.height ?? 0);
    })
    .toBeLessThan(fieldBox?.y ?? 0);
  await shot(page, 'rifiuto');
  expect(await shifts(pc, '2027-01-04', '2027-01-09')).toEqual(before);
  await page.unroute('**/trpc/confirmations.confirm*');

  await card.getByRole('button', { name: 'Salva 4 giorni' }).click();
  await expect(page.getByRole('group', { name: 'Salvato: Nives: 4 giorni, dal 4 al 9 gennaio' })).toBeVisible();
  await shot(page, 'settimana-salvata');
  expect(await shifts(pc, '2027-01-04', '2027-01-09')).toEqual([
    '2027-01-04 08:00-14:00',
    '2027-01-05 10:00-13:00',
    '2027-01-07 08:00-15:00',
    '2027-01-08 15:00-19:00',
    '2027-01-09 09:00-13:00',
  ]);
});

test('270: the same card in the desk Assistente panel at 4K', async ({ page, pc }) => {
  await start(pc);
  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.goto('/desk');
  await dockOf(page).getByRole('button', { name: 'Assistente', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Assistente' });
  await panel.getByPlaceholder('Chiedi a Hub').fill(WEEK);
  await panel.getByRole('button', { name: 'Invia' }).click();
  const card = proposalCard(panel, 'Turni di Nives');
  await expect(card.getByRole('button', { name: 'Salva 5 giorni' })).toBeVisible();
  await shot(page, 'desk-settimana');
  await card.getByRole('button', { name: 'Salva 5 giorni' }).click();
  await expect(page.getByRole('group', { name: 'Salvato: Nives: 5 giorni, dal 4 al 9 gennaio' })).toBeVisible();
});
