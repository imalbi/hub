import { expect, TEST_NOW, test } from './fixtures.ts';
import { controlSockets } from './sockets.ts';
import { SERVER_URL } from './hosts.ts';

// The fake desktop records lock, power, workspace and monitor commands and never runs them; server tests check the argv.
test.beforeEach(async ({ page }) => {
  await page.goto('/desk/system');
});

const thisPc = (page: import('@playwright/test').Page) => page.getByRole('region', { name: 'Questo PC' });

test('the Sistema zone shows the consumption of the fake powerstat dir and the server uptime', async ({ page }) => {
  const power = page.getByRole('region', { name: 'Consumo' });
  await expect(power.getByText('212 W', { exact: true })).toBeVisible();
  await expect(power.locator('[data-readout]')).toHaveText('212 W');
  await expect(page.getByRole('region', { name: 'Server' }).locator('[data-readout]').first()).toHaveText(
    /^\d+ (s|min|h)$/,
  );
  await expect(power.getByText('Consumo, 0,15 kWh oggi')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Server' })).toBeVisible();
});

test('without a powerstat directory Consumo is gone and Server takes the whole bottom row', async ({ page }) => {
  // The page's own subscription answers `null`, which is what the server sends when `powerstatDir` is not set.
  await page.routeWebSocket(/\/trpc/, (socket) => {
    const server = socket.connectToServer();
    const powerIds = new Set<unknown>();
    socket.onMessage((message) => {
      for (const request of [JSON.parse(message.toString())].flat())
        if (request?.params?.path === 'system.onPower') powerIds.add(request.id);
      server.send(message);
    });
    server.onMessage((message) => {
      const reply = JSON.parse(message.toString());
      if (powerIds.has(reply?.id) && reply.result?.type === 'data')
        socket.send(JSON.stringify({ ...reply, result: { ...reply.result, data: null } }));
      else socket.send(message);
    });
  });
  await page.reload();
  const server = page.getByRole('region', { name: 'Server' });
  await expect(server).toBeVisible();
  await expect(page.getByRole('region', { name: 'Consumo' })).toHaveCount(0);
  const audio = await page.getByRole('region', { name: 'Audio', exact: true }).boundingBox();
  const figure = await server.boundingBox();
  if (!audio || !figure) throw new Error('missing box');
  // Alone in its row: about the whole panel width, not half of it.
  expect(figure.width).toBeGreaterThan(audio.width * 0.8);
  // Panoramica remains free of a status line when power readings are unavailable.
  await page.goto('/desk');
  await expect(page.getByRole('contentinfo')).toHaveCount(0);
});

test('lock and the workspaces run with a tap, power actions only after a hold', async ({ page }) => {
  const pc = thisPc(page);
  for (const [row, name] of [
    ['Blocca lo schermo', 'Blocca'],
    ['Chat', 'Apri o chiudi Chat'],
    ['Lettore', 'Apri o chiudi Lettore'],
  ]) {
    const button = pc.getByRole('group', { name: row, exact: true }).getByRole('button', { name, exact: true });
    await button.click();
    await expect(button).toHaveAttribute('data-status', 'success');
  }
  const powerOff = pc.getByRole('button', { name: 'Tieni premuto per spegnere il PC' });
  await page.clock.install();
  await powerOff.click();
  await page.clock.runFor(1000);
  await expect(powerOff).toContainText('Spegni');
  await powerOff.hover();
  await page.mouse.down();
  await page.clock.runFor(900);
  await page.mouse.up();
  await expect(powerOff).toContainText('Inviato');
});

test('the rows keep the order of the board: this PC, then the audio rows, readings last', async ({ page }) => {
  const pcRows = thisPc(page).getByRole('group');
  await expect(pcRows.first()).toHaveAccessibleName('Blocca lo schermo');
  // The monitor row arrives with its own query: read the order only once it is there.
  await expect(thisPc(page).getByRole('group', { name: 'Monitor secondario', exact: true })).toBeVisible();
  const names = await pcRows.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')));
  expect(names.slice(0, 5)).toEqual(['Blocca lo schermo', 'Chat', 'Lettore', 'Webcam', 'Monitor secondario']);
  const audio = page.getByRole('region', { name: 'Audio', exact: true });
  await expect(audio.getByRole('toolbar', { name: 'Uscite configurate' })).toBeVisible();
  await expect(audio.getByRole('slider', { name: 'Volume' })).toBeVisible();
  await expect(audio.getByRole('button', { name: 'Silenzia uscita audio' })).toBeVisible();
  await expect(audio.getByRole('button', { name: 'Silenzia microfono' })).toBeVisible();
});

test('a monitor row turns its own monitor on and off and follows the owner shortcut', async ({ page, pc }) => {
  const row = (label: string) => thisPc(page).getByRole('group', { name: label, exact: true });
  const calls = async () => (await (await pc.get(`${SERVER_URL}/__fake/system`)).json()).calls;
  const before = (await calls()).length;
  try {
    await expect(row('Monitor secondario')).toContainText('Spento');
    await row('Monitor secondario').getByRole('button', { name: 'Accendi Monitor secondario' }).click();
    await expect(row('Monitor secondario')).toContainText('Acceso');
    await expect(row('Monitor secondario').getByRole('button', { name: 'Spegni Monitor secondario' })).toBeVisible();
    expect((await calls()).slice(before)).toEqual([['fake-monitor-DP-2']]);
    // The shortcut flips it without Hub being asked; the row catches up at the next poll.
    await pc.post(`${SERVER_URL}/__fake/monitor`, { data: { output: 'DP-2', disabled: true } });
    await expect(row('Monitor secondario')).toContainText('Spento', { timeout: 15_000 });
  } finally {
    await pc.post(`${SERVER_URL}/__fake/monitor`, { data: { output: 'DP-2', disabled: true } });
  }
});

test('the hold ring is centered and loading replaces the fingerprint', async ({ page }) => {
  await page.routeWebSocket(/\/trpc/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (!message.toString().includes('system.powerOff')) server.send(message);
    });
  });
  await page.reload();
  const button = page.getByRole('button', { name: 'Tieni premuto per spegnere il PC' });
  await expect(button).toBeVisible();
  const icon = button.locator(':scope > span[aria-hidden="true"]');
  const centerDelta = await icon.evaluate((element) => {
    const ring = element.querySelector(':scope > svg');
    if (!ring) return null;
    const iconRect = element.getBoundingClientRect();
    const ringRect = ring.getBoundingClientRect();
    return {
      x: iconRect.x + iconRect.width / 2 - ringRect.x - ringRect.width / 2,
      y: iconRect.y + iconRect.height / 2 - ringRect.y - ringRect.height / 2,
    };
  });
  expect(centerDelta).not.toBeNull();
  if (!centerDelta) throw new Error('Missing hold icon geometry');
  expect(Math.abs(centerDelta.x)).toBeLessThan(1);
  expect(Math.abs(centerDelta.y)).toBeLessThan(1);

  await page.clock.install();
  await button.hover();
  await page.mouse.down();
  await page.clock.runFor(800);
  await expect(button).toHaveAttribute('aria-busy', 'true');
  expect(
    await icon
      .locator('span')
      .first()
      .evaluate((element) => getComputedStyle(element).opacity),
  ).toBe('0');
  await page.mouse.up();
});

// Chromium runs with its fake camera and microphone (playwright.config.ts), so the preview is real.
test('the webcam dialog shows the camera, and closing it ends every track, also on a route change', async ({
  page,
}) => {
  const open = () => thisPc(page).getByRole('button', { name: 'Anteprima webcam' }).click();
  const dialog = page.getByRole('dialog', { name: 'Anteprima webcam' });
  await open();
  const video = dialog.locator('video');
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((el) => el instanceof HTMLVideoElement && el.videoWidth > 0)).toBe(true);
  await expect(dialog.getByRole('meter', { name: 'Livello del microfono' })).toBeAttached();
  const tracks = await video.evaluateHandle((el) =>
    el instanceof HTMLVideoElement && el.srcObject instanceof MediaStream ? el.srcObject.getTracks() : [],
  );
  const states = () => tracks.evaluate((list) => list.map((track) => track.readyState));
  expect(await states()).toEqual(['live', 'live']);

  await dialog.getByRole('button', { name: "Chiudi l'anteprima" }).click();
  await expect.poll(states).toEqual(['ended', 'ended']);

  await open();
  const second = await dialog
    .locator('video')
    .evaluateHandle((el) =>
      el instanceof HTMLVideoElement && el.srcObject instanceof MediaStream ? el.srcObject.getTracks() : [],
    );
  await expect.poll(() => second.evaluate((list) => list.map((track) => track.readyState))).toEqual(['live', 'live']);
  // The rail link sits behind the modal, so navigate the way a shortcut would: the app router, not a click.
  await page.evaluate(() => history.pushState({}, '', '/desk/devices'));
  await page.evaluate(() => dispatchEvent(new PopStateEvent('popstate')));
  await expect(page.getByRole('heading', { level: 1, name: 'Dispositivi' })).toBeVisible();
  await expect.poll(() => second.evaluate((list) => list.map((track) => track.readyState))).toEqual(['ended', 'ended']);
});

for (const [name, sentence] of [
  ['NotAllowedError', 'Permesso negato: consenti webcam e microfono a questo sito nelle impostazioni del browser.'],
  ['NotFoundError', 'Nessuna webcam trovata su questo PC.'],
] as const) {
  test(`the webcam dialog says so when the browser answers ${name}`, async ({ page }) => {
    await page.addInitScript((errorName) => {
      let requests = 0;
      navigator.mediaDevices.getUserMedia = () => {
        document.documentElement.dataset.cameraRequests = String(++requests);
        return Promise.reject(new DOMException('refused', errorName));
      };
    }, name);
    await page.reload();
    await thisPc(page).getByRole('button', { name: 'Anteprima webcam' }).click();
    const dialog = page.getByRole('dialog', { name: 'Anteprima webcam' });
    await expect(dialog.getByRole('alert')).toHaveText(sentence);
    expect(await page.evaluate(() => document.documentElement.dataset.cameraRequests)).toBe(
      name === 'NotAllowedError' ? '1' : '2',
    );
    await expect(dialog.locator('video')).toHaveCount(0);
  });
}

test('the Backup row says it never ran, then shows the time and count a run answers', async ({ page }) => {
  const row = thisPc(page).getByRole('group', { name: 'Backup', exact: true });
  await expect(row).toContainText('Mai eseguito');
  await expect(row).not.toContainText('Copia del server');
  // A fixed answer: the fake must not copy anything.
  await page.clock.setFixedTime(TEST_NOW);
  const at = new Date(TEST_NOW);
  at.setHours(3, 12, 0, 0);
  const date = `${TEST_NOW.getFullYear()}-${String(TEST_NOW.getMonth() + 1).padStart(2, '0')}-${String(TEST_NOW.getDate()).padStart(2, '0')}`;
  await page.route('**/trpc/backup.run*', (route) =>
    route.fulfill({
      json: [{ result: { data: { status: 'ok', at: at.getTime(), date, copies: 4, bytes: 1024 } } }],
    }),
  );
  await row.getByRole('button', { name: 'Esegui backup' }).click();
  await expect(row).toContainText('oggi, 03:12 · 4 copie');
  await expect(row).not.toContainText('Copia del server');
});

test('configured orientation commands turn on an off monitor and keep the live state in sync', async ({ page, pc }) => {
  const row = thisPc(page).getByRole('group', { name: 'Monitor secondario', exact: true });
  const horizontal = row.getByRole('button', { name: 'Orizzontale Monitor secondario', exact: true });
  const vertical = row.getByRole('button', { name: 'Verticale Monitor secondario', exact: true });
  const status = await pc.get('/trpc/system.monitors');
  const [{ output }] = (await status.json()).result.data;
  const calls = async () => (await (await pc.get(`${SERVER_URL}/__fake/system`)).json()).calls;
  const before = (await calls()).length;
  try {
    await expect(row).toContainText('Spento');
    await expect(horizontal).toBeEnabled();
    await expect(vertical).toBeEnabled();
    await vertical.click();
    await expect(row).toContainText('Acceso (verticale)');
    await expect(vertical).toBeDisabled();
    await expect(horizontal).toBeEnabled();
    await horizontal.click();
    await expect(row).toContainText('Acceso (orizzontale)');
    await expect(horizontal).toBeDisabled();
    await expect(vertical).toBeEnabled();
    expect((await calls()).slice(before)).toEqual([[`fake-vertical-${output}`], [`fake-horizontal-${output}`]]);
  } finally {
    await pc.post(`${SERVER_URL}/__fake/monitor`, { data: { output, disabled: true, transform: 1 } });
  }
});

for (const state of ['absent', 'unknown', 'unconfigured']) {
  test(`monitor orientation controls respect ${state} status`, async ({ page }) => {
    await page.routeWebSocket(/\/trpc/, (socket) => {
      const server = socket.connectToServer();
      const ids = new Set<unknown>();
      socket.onMessage((message) => {
        for (const request of [JSON.parse(message.toString())].flat())
          if (request?.params?.path === 'system.onMonitors') ids.add(request.id);
        server.send(message);
      });
      server.onMessage((message) => {
        const reply = JSON.parse(message.toString());
        if (ids.has(reply?.id) && reply.result?.type === 'data' && Array.isArray(reply.result.data)) {
          reply.result.data = reply.result.data.map((monitor: object) => ({
            ...monitor,
            ...(state === 'unconfigured'
              ? { supportsHorizontal: false, supportsVertical: false }
              : { state, orientation: null }),
          }));
          socket.send(JSON.stringify(reply));
        } else socket.send(message);
      });
    });
    await page.reload();
    const row = thisPc(page).getByRole('group', { name: 'Monitor secondario', exact: true });
    if (state === 'unconfigured') {
      await expect(row.getByRole('button', { name: /^Orizzontale|^Verticale/ })).toHaveCount(0);
      await expect(row.getByRole('button', { name: 'Accendi Monitor secondario' })).toBeEnabled();
    } else {
      await expect(row).toContainText(state === 'absent' ? 'Non collegato' : 'Sconosciuto');
      for (const button of await row.getByRole('button').all()) await expect(button).toBeDisabled();
    }
  });
}

test('monitor orientation controls disable while disconnected and recover', async ({ page }) => {
  const sockets = await controlSockets(page);
  await page.reload();
  const row = thisPc(page).getByRole('group', { name: 'Monitor secondario', exact: true });
  const horizontal = row.getByRole('button', { name: 'Orizzontale Monitor secondario', exact: true });
  await expect(horizontal).toBeEnabled();
  await sockets.cut();
  for (const button of await row.getByRole('button').all()) await expect(button).toBeDisabled();
  await sockets.restore();
  await expect(horizontal).toBeEnabled();
});

for (const failure of ['NotFoundError', 'OverconstrainedError']) {
  test(`webcam retries video-only after audio ${failure} and closes every track`, async ({ page }) => {
    await page.addInitScript((name) => {
      const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      const requests: MediaStreamConstraints[] = [];
      navigator.mediaDevices.getUserMedia = (constraints) => {
        requests.push(constraints ?? {});
        document.documentElement.dataset.cameraRequests = JSON.stringify(requests);
        return constraints?.audio ? Promise.reject(new DOMException('missing audio', name)) : original(constraints);
      };
    }, failure);
    await page.reload();
    await thisPc(page).getByRole('button', { name: 'Anteprima webcam' }).click();
    const dialog = page.getByRole('dialog', { name: 'Anteprima webcam' });
    const video = dialog.locator('video');
    await expect(video).toBeVisible();
    const tracks = await video.evaluateHandle((node) => {
      if (!(node instanceof HTMLVideoElement) || !(node.srcObject instanceof MediaStream)) throw new Error('no stream');
      return node.srcObject.getTracks();
    });
    expect(await tracks.evaluate((items) => items.map((track) => [track.kind, track.readyState]))).toEqual([
      ['video', 'live'],
    ]);
    expect(await page.evaluate(() => JSON.parse(document.documentElement.dataset.cameraRequests ?? '[]'))).toEqual([
      { video: true, audio: true },
      { video: true, audio: false },
    ]);
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await expect(dialog.getByRole('meter')).toHaveCount(0);
    await dialog.getByRole('button', { name: "Chiudi l'anteprima" }).click();
    await expect.poll(() => tracks.evaluate((items) => items.map((track) => track.readyState))).toEqual(['ended']);
  });
}

test('closing a pending webcam request stops all late tracks', async ({ page }) => {
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await original(constraints);
      document.documentElement.dataset.cameraReady = 'true';
      await new Promise<void>((resolve) => window.addEventListener('release-camera', () => resolve(), { once: true }));
      // Keep track states observable after the preview has unmounted.
      queueMicrotask(() =>
        setTimeout(() => {
          document.documentElement.dataset.cameraStates = JSON.stringify(
            stream.getTracks().map((track) => track.readyState),
          );
        }, 0),
      );
      return stream;
    };
  });
  await page.reload();
  await thisPc(page).getByRole('button', { name: 'Anteprima webcam' }).click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.cameraReady)).toBe('true');
  await page
    .getByRole('dialog', { name: 'Anteprima webcam' })
    .getByRole('button', { name: "Chiudi l'anteprima" })
    .click();
  await page.evaluate(() => window.dispatchEvent(new Event('release-camera')));
  await expect
    .poll(() => page.evaluate(() => JSON.parse(document.documentElement.dataset.cameraStates ?? '[]')))
    .toEqual(['ended', 'ended']);
});

test('local engine row stays hidden when healthy and warns when GTT spills to RAM', async ({ page }) => {
  await expect(thisPc(page).getByRole('group', { name: 'Motore locale', exact: true })).toHaveCount(0);

  await page.routeWebSocket(/\/trpc/, (socket) => {
    const server = socket.connectToServer();
    const localEngineIds = new Set<unknown>();
    socket.onMessage((message) => {
      for (const request of [JSON.parse(message.toString())].flat()) {
        if (request?.params?.path === 'system.onLocalEngine') localEngineIds.add(request.id);
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const reply = JSON.parse(message.toString());
      if (localEngineIds.has(reply?.id) && reply.result?.type === 'data') {
        socket.send(
          JSON.stringify({
            ...reply,
            result: { ...reply.result, data: { spilled: true, processGttMib: 1506, cardGttMib: 1800 } },
          }),
        );
      } else {
        socket.send(message);
      }
    });
  });

  await page.reload();
  const row = thisPc(page).getByRole('group', { name: 'Motore locale', exact: true });
  await expect(row).toBeVisible();
  await expect(row.getByText('Il motore locale usa la RAM: più lento')).toBeVisible();
});

test('missing program rows stay hidden when all tools exist and warn per module when missing', async ({ page }) => {
  await expect(thisPc(page).getByText(/Manca pdftotext/)).toHaveCount(0);

  await page.route('**/trpc/*settings.modules*', async (route) => {
    const response = await route.fetch();
    const body: unknown = await response.json();
    const paths = new URL(route.request().url()).pathname.replace('/trpc/', '').split(',');
    if (Array.isArray(body)) {
      for (let index = 0; index < paths.length; index++) {
        if (paths[index] !== 'settings.modules') continue;
        const data = body[index]?.result?.data;
        if (Array.isArray(data)) {
          data.push({
            name: 'studio',
            kind: 'private',
            status: 'on',
            hasConfig: false,
            missingTools: ['pdftotext'],
          });
        }
      }
    }
    await route.fulfill({ response, json: body });
  });

  await page.reload();
  const row = thisPc(page).getByRole('group', { name: 'Studio', exact: true });
  await expect(row).toBeVisible();
  await expect(row.getByText('Manca pdftotext: serve a Studio')).toBeVisible();
});

test('the Backup row says when the last copy outside home was made, or that there never was one', async ({ page }) => {
  await page.clock.setFixedTime(TEST_NOW);
  const at = new Date(TEST_NOW);
  at.setHours(3, 12, 0, 0);
  let offsite: number | null = null;
  // The queries of a page travel in one batch: change the state's own answer and leave the rest.
  await page.route(/\/trpc\/[^?]*backup\.state/, async (route) => {
    const paths = new URL(route.request().url()).pathname.split('/trpc/')[1]?.split(',') ?? [];
    const answers = await (await route.fetch()).json();
    answers[paths.indexOf('backup.state')] = {
      result: { data: { status: 'ok', at: at.getTime(), date: '2030-05-20', copies: 4, bytes: 1024, offsite } },
    };
    await route.fulfill({ json: answers });
  });
  await page.reload();
  const row = thisPc(page).getByRole('group', { name: 'Backup', exact: true });
  await expect(row).toContainText('Copia fuori casa: mai');
  await page.screenshot({ path: test.info().outputPath('offsite-never.png') });
  offsite = at.getTime();
  await page.reload();
  await expect(row).toContainText('Copia fuori casa: oggi, 03:12');
  await page.screenshot({ path: test.info().outputPath('offsite.png') });
});
