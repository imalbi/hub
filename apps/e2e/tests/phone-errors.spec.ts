import type { Page } from '@playwright/test';
import { clean } from './calendar-data.ts';
import { expect, test } from './fixtures.ts';

const json = { 'content-type': 'application/json' };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** `calendar.range` answers with a server error until the returned function is called. */
async function breakRange(page: Page) {
  let broken = true;
  await page.route(/\/trpc\/[^?]*calendar\.range/, async (route) => {
    if (!broken) return route.continue();
    const names = decodeURIComponent(new URL(route.request().url()).pathname.replace('/trpc/', '')).split(',');
    const error = {
      error: { message: 'down', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } },
    };
    const response = await route.fetch();
    const body: unknown[] = await response.json();
    return route.fulfill({
      status: 207,
      json: body.map((reply, i) => (names[i] === 'calendar.range' ? error : reply)),
    });
  });
  return () => {
    broken = false;
  };
}

/** The post-it subscription fails until the returned function is called. */
async function breakNotes(page: Page) {
  let broken = true;
  await page.routeWebSocket(/\/trpc/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (broken && message !== 'PING' && message !== 'PONG') {
        const value: unknown = JSON.parse(message.toString());
        const requests: unknown[] = Array.isArray(value) ? value : [value];
        const isNotes = (request: unknown) =>
          isObject(request) && isObject(request.params) && request.params.path === 'notes.onOpen';
        for (const request of requests.filter(isNotes))
          if (isObject(request))
            socket.send(
              JSON.stringify({
                id: request.id,
                error: { message: 'down', code: -32603, data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 } },
              }),
            );
        const rest = requests.filter((request) => !isNotes(request));
        if (rest.length) server.send(JSON.stringify(Array.isArray(value) ? rest : rest[0]));
        return;
      }
      server.send(message);
    });
    server.onMessage((message) => socket.send(message));
  });
  return () => {
    broken = false;
  };
}

test.beforeEach(async ({ page, pc }) => {
  await clean(pc);
  await page.setViewportSize({ width: 375, height: 812 });
});

test.afterEach(async ({ pc }) => {
  await clean(pc);
});

for (const [path, empty, shot] of [
  ['/desk', 'Niente in programma per oggi', 'today'],
  ['/desk/calendar', 'Niente in programma', 'calendar'],
] as const) {
  test(`phone ${shot} says the events could not be read, not that there are none`, async ({ page, pc }) => {
    await pc.post('/trpc/calendar.add', {
      data: { title: 'Visita di Nives', day: '2026-11-04', start: '23:00' },
      headers: json,
    });
    await page.clock.setFixedTime(new Date('2026-11-04T10:00:00+01:00'));
    const mend = await breakRange(page);
    await page.goto(path);
    const failure = page.getByRole('alert').filter({ hasText: 'Non disponibile' });
    await expect(failure).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(empty)).toHaveCount(0);
    mend();
    await failure.getByRole('button', { name: 'Riprova' }).click();
    await expect(page.getByText('Visita di Nives')).toBeVisible();
    await expect(failure).toHaveCount(0);
  });

  test(`phone ${shot} says the post-its could not be read, not that there are none`, async ({ page, pc }) => {
    await pc.post('/trpc/notes.add', { data: { text: 'Chiamare Amos', forDay: '2026-11-04' }, headers: json });
    await page.clock.setFixedTime(new Date('2026-11-04T10:00:00+01:00'));
    const mend = await breakNotes(page);
    await page.goto(path);
    const failure = page.getByRole('alert').filter({ hasText: 'Non disponibile' });
    await expect(failure).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(empty)).toHaveCount(0);
    mend();
    await failure.getByRole('button', { name: 'Riprova' }).click();
    await expect(page.getByText('Chiamare Amos')).toBeVisible();
    await expect(failure).toHaveCount(0);
  });
}
