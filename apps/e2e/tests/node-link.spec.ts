import { expect, test, type APIRequestContext, type Page } from './fixtures.ts';
import { DECK_STATE, PHONE_URL, SERVER_URL } from './hosts.ts';
import { controlSockets } from './sockets.ts';

const RESTARTED = { timeout: 30_000 };
const TEST_TARGETS = {
  'pc-main': {
    mac: '00:00:5e:00:53:01',
    broadcast: '192.0.2.255',
  },
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

async function readNodeState(
  pc: APIRequestContext,
): Promise<{ role: string; peers: Array<{ nodeId: string; online: boolean }> } | null> {
  try {
    const res = await pc.get('/trpc/nodes.state');
    if (!res.ok()) return null;
    const body: unknown = await res.json();
    if (!isRecord(body) || !isRecord(body.result) || !isRecord(body.result.data)) return null;
    const data = body.result.data;
    if (typeof data.role !== 'string' || !Array.isArray(data.peers)) return null;
    const peers = data.peers.filter(
      (item): item is { nodeId: string; online: boolean } =>
        isRecord(item) && typeof item.nodeId === 'string' && typeof item.online === 'boolean',
    );
    return { role: data.role, peers };
  } catch {
    return null;
  }
}

async function setNode(pc: APIRequestContext, body: { online?: boolean; skewMs?: number; reset?: boolean }) {
  const res = await pc.post(`${SERVER_URL}/__fake/node`, { data: body });
  expect(res.ok()).toBe(true);
  const payload: unknown = await res.json();
  const pendingRestart = isRecord(payload) && (payload.restarting === true || payload.resetting === true);
  if (body.reset) {
    const expectedRole = process.env.HUB_E2E_NODE === '1' ? 'primary' : 'standalone';
    await expect
      .poll(async () => {
        const state = await readNodeState(pc);
        if (!state || state.role !== expectedRole) return false;
        return expectedRole === 'primary'
          ? state.peers.some((peer) => peer.nodeId === 'pc-main' && peer.online)
          : state.peers.length === 0;
      }, RESTARTED)
      .toBe(true);
    return;
  }
  if (pendingRestart || body.online !== undefined) {
    const expectedOnline = body.online ?? true;
    await expect
      .poll(async () => {
        const state = await readNodeState(pc);
        if (!state || state.role !== 'primary') return null;
        return state.peers.find((peer) => peer.nodeId === 'pc-main')?.online ?? null;
      }, RESTARTED)
      .toBe(expectedOnline);
  }
}

async function readTargets(pc: APIRequestContext): Promise<string[] | null> {
  const res = await pc.get('/trpc/wake.targets');
  if (!res.ok()) return null;
  const body: unknown = await res.json();
  if (!isRecord(body) || !isRecord(body.result) || !Array.isArray(body.result.data)) return null;
  return body.result.data.filter((item): item is string => typeof item === 'string');
}

async function setWakeTargets(pc: APIRequestContext, targets: Record<string, { mac: string; broadcast?: string }>) {
  const res = await pc.post(`${SERVER_URL}/__fake/wake`, { data: { clear: true, targets } });
  expect(res.ok()).toBe(true);
  const expected = Object.keys(targets).toSorted();
  await expect
    .poll(async () => {
      try {
        const current = await readTargets(pc);
        return current ? current.toSorted().join(',') : null;
      } catch {
        return null;
      }
    }, RESTARTED)
    .toBe(expected.join(','));
}

async function readWakePacketCount(pc: APIRequestContext): Promise<number> {
  const res = await pc.get(`${SERVER_URL}/__fake/wake`);
  expect(res.ok()).toBe(true);
  const body: unknown = await res.json();
  if (!isRecord(body) || !Array.isArray(body.packets)) return 0;
  return body.packets.length;
}

async function openDeck(browser: {
  newContext: (options: {
    baseURL: string;
    storageState: string;
    viewport: { width: number; height: number };
    deviceScaleFactor: number;
  }) => Promise<{ newPage: () => Promise<Page>; close: () => Promise<void> }>;
}) {
  const context = await browser.newContext({
    baseURL: PHONE_URL,
    storageState: DECK_STATE,
    viewport: { width: 375, height: 812 },
    deviceScaleFactor: 3,
  });
  const page = await context.newPage();
  return { context, page };
}

test.describe('node-link UI degradation', () => {
  test.beforeEach(async ({ pc }) => {
    await setNode(pc, { online: true, skewMs: 0 });
  });

  test('C1: Deck PC tiles leave with the PC while Pomodoro stays and Accendi PC appears, and come back live', async ({
    pc,
    browser,
  }) => {
    await setWakeTargets(pc, TEST_TARGETS);
    await setNode(pc, { online: true });
    const { context, page } = await openDeck(browser);
    try {
      await page.goto('/deck');
      const audioTile = page.getByRole('button', { name: /^Audio:/ });
      const micTile = page.getByRole('button', { name: /^Microfono:/ });
      const hubTile = page.getByRole('button', { name: /^Hub:/ });
      const lockTile = page.getByRole('button', { name: /^Blocca:/ });
      const pomodoroTile = page.getByRole('button', { name: /^Pomodoro:/ });
      const wakeTile = page.getByRole('button', { name: /^Accendi PC:/ });

      await expect(audioTile).toBeEnabled();
      await expect(pomodoroTile).toBeEnabled();
      // A magic packet does nothing to a PC that is on.
      await expect(wakeTile).toHaveCount(0);

      // The PC goes off: nothing the owner cannot press stays on the deck.
      await setNode(pc, { online: false });
      const deskPage = page.getByRole('region', { name: 'Scrivania', exact: true });
      await expect(audioTile).toHaveCount(0);
      for (const tile of [micTile, hubTile, lockTile]) await expect(tile).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^(Chat|Lettore):/ })).toHaveCount(0);
      await expect(deskPage.getByRole('button')).toHaveCount(2);

      // Local Pomodoro and Accendi PC stay enabled and working.
      await expect(pomodoroTile).toBeEnabled();
      await expect(wakeTile).toBeEnabled();
      await wakeTile.click();
      await expect.poll(() => readWakePacketCount(pc)).toBe(1);

      // Reconnecting restores interactive controls live without reloading the page.
      await setNode(pc, { online: true });
      await expect(audioTile).toBeEnabled();
      for (const tile of [micTile, hubTile, lockTile]) await expect(tile).toBeEnabled();
      await expect(wakeTile).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test('C2: with the PC off the deck hides now-playing and the Sistema tiles but keeps theme and tile order, also when opened that way', async ({
    pc,
    browser,
  }) => {
    const { context, page } = await openDeck(browser);
    try {
      await page.goto('/deck');
      const nowPlaying = page.getByRole('region', { name: 'In riproduzione' });
      await expect(nowPlaying).toBeVisible();

      await page.getByRole('button', { name: 'Vai a Sistema' }).click();
      const systemPage = page.getByRole('region', { name: 'Sistema', exact: true });
      await expect(systemPage).toBeVisible();
      await expect(systemPage.getByRole('button', { name: 'Tieni premuto per sospendere il PC' })).toBeEnabled();
      await expect(systemPage.getByRole('button', { name: 'Tieni premuto per riavviare il PC' })).toBeEnabled();
      await expect(systemPage.getByRole('button', { name: 'Tieni premuto per spegnere il PC' })).toBeEnabled();
      await expect(systemPage.getByRole('button', { name: /^Monitor secondario:/ })).toBeEnabled();

      await setNode(pc, { online: false });
      await expect(nowPlaying).toHaveCount(0);
      const pcTiles = systemPage.getByRole('button', { name: /Monitor secondario|sospendere|riavviare|spegnere/ });
      for (const open of ['while the deck is open', 'from the start']) {
        if (open === 'from the start') await page.reload();
        await expect(systemPage, open).toBeVisible();
        await expect(pcTiles, open).toHaveCount(0);
        await expect(systemPage.getByText('Consumo'), open).toHaveCount(0);
        await expect(systemPage.getByRole('button', { name: 'Ordine dei comandi' }), open).toBeEnabled();
      }

      // Live recovery brings back now-playing bar and enabled Sistema actions.
      await setNode(pc, { online: true });
      await expect(nowPlaying).toBeVisible();
      await expect(systemPage.getByRole('button', { name: 'Tieni premuto per sospendere il PC' })).toBeEnabled();
      await expect(systemPage.getByRole('button', { name: 'Tieni premuto per riavviare il PC' })).toBeEnabled();
      await expect(systemPage.getByRole('button', { name: 'Tieni premuto per spegnere il PC' })).toBeEnabled();
      await expect(systemPage.getByRole('button', { name: /^Monitor secondario:/ })).toBeEnabled();
    } finally {
      await context.close();
    }
  });

  test('C3: Desk widgets Audio, Media, Controlli PC and Consumo render compact PcOffNote when PC is off', async ({
    page,
    pc,
  }) => {
    await setWakeTargets(pc, TEST_TARGETS);
    await setNode(pc, { online: true });
    await page.setViewportSize({ width: 1920, height: 1080 });
    const saveRes = await pc.post('/trpc/layout.save', {
      data: {
        zone: 'overview',
        items: [
          { widget: 'audio', size: 'small', x: 0, y: 0 },
          { widget: 'media', size: 'small', x: 1, y: 0 },
          { widget: 'power', size: 'small', x: 2, y: 0 },
          { widget: 'controls', size: 'wide', x: 0, y: 1 },
          { widget: 'pomodoro', size: 'small', x: 2, y: 1 },
        ],
      },
    });
    expect(saveRes.ok()).toBe(true);
    try {
      await page.goto('/desk');
      const audioWidget = page.locator('[data-widget="audio"]');
      const mediaWidget = page.locator('[data-widget="media"]');
      const controlsWidget = page.locator('[data-widget="controls"]');
      const powerWidget = page.locator('[data-widget="power"]');
      const pomodoroWidget = page.locator('[data-widget="pomodoro"]');

      await expect(audioWidget).toBeVisible();
      await expect(mediaWidget).toBeVisible();
      await expect(controlsWidget).toBeVisible();
      await expect(powerWidget).toBeVisible();
      await expect(pomodoroWidget).toBeVisible();

      await setNode(pc, { online: false });
      for (const widget of [audioWidget, mediaWidget, controlsWidget, powerWidget]) {
        await expect(widget.getByText('PC spento')).toBeVisible();
        await expect(widget.getByText('Torna appena si riaccende.')).toBeVisible();
        await expect(widget.getByRole('button', { name: 'Accendi PC' })).toBeEnabled();
      }
      // Negative check: local Pomodoro widget does not degrade when the PC goes offline.
      await expect(pomodoroWidget.getByText('PC spento')).toHaveCount(0);
    } finally {
      await pc.post('/trpc/layout.reset', {
        data: { zone: 'overview' },
        headers: { 'content-type': 'application/json' },
      });
    }
  });

  test('C3: Desk Media at 4K shows PcOffNote with/without wake target, hides dock music chip, and logs no console or raw node errors', async ({
    page,
    pc,
  }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', (res) => {
      if (res.status() >= 400) consoleErrors.push(`${res.status()} ${res.url()}`);
    });

    await setWakeTargets(pc, TEST_TARGETS);
    await setNode(pc, { online: true });
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk/media');

    const dock = page.getByRole('complementary', { name: /^Dock: / });
    await expect(dock.getByRole('button', { name: 'Title' })).toBeVisible();
    // Wait for media.art to settle before dropping the peer so we do not race an in-flight cover request.
    await expect(dock.locator('img').first()).toBeVisible();

    // Go offline with wake target configured: PcOffNote renders with Accendi PC button and dock music chip disappears.
    await setNode(pc, { online: false });
    await expect(page.getByRole('heading', { name: 'PC spento' })).toBeVisible();
    await expect(page.getByText('Audio, media e comandi del PC tornano appena si riaccende.')).toBeVisible();
    const wakeBtn = page.getByRole('button', { name: 'Accendi PC' });
    await expect(wakeBtn).toBeEnabled();
    await expect(dock.getByRole('button', { name: 'Title' })).toHaveCount(0);
    await expect(page.getByText('Connessione persa')).toHaveCount(0);
    await expect(page.getByText(/PRECONDITION|Peer node offline/)).toHaveCount(0);

    await wakeBtn.click();
    await expect.poll(() => readWakePacketCount(pc)).toBe(1);

    // Park off-app while /__fake/wake restarts the test server so the reload itself exercises normal WS setup.
    await page.goto('about:blank');
    await setWakeTargets(pc, {});
    await page.goto('/desk/media');
    await expect(page.getByRole('heading', { name: 'PC spento' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Accendi PC' })).toHaveCount(0);
    await expect(page.getByText(/Impostazioni, Accendi PC/)).toBeVisible();
    await expect(page.getByText('Connessione persa')).toHaveCount(0);
    await expect(page.getByText(/PRECONDITION|Peer node offline/)).toHaveCount(0);
    expect(consoleErrors).toEqual([]);
  });

  test('C4: Palette hides audio output action offline and restores it online while Pomodoro stays present', async ({
    page,
    pc,
  }) => {
    await setWakeTargets(pc, TEST_TARGETS);
    await setNode(pc, { online: false });
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/desk');

    const dock = page.getByRole('complementary', { name: /^Dock: / });
    await dock.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' }).click();
    const field = dock.getByRole('combobox', { name: 'Chiedi o esegui' });
    await field.fill('Cambia uscita audio');
    await expect(dock.getByRole('option', { name: /Cambia uscita audio/ })).toHaveCount(0);

    await field.fill('Avvia Pomodoro');
    await expect(dock.getByRole('option', { name: /Avvia Pomodoro/ })).toHaveCount(1);

    await field.fill('Accendi PC');
    await expect(dock.getByRole('option', { name: /Accendi PC/ })).toHaveCount(1);

    await setNode(pc, { online: true });
    await field.fill('Cambia uscita audio');
    await expect(dock.getByRole('option', { name: /Cambia uscita audio/ })).toHaveCount(1);
    await field.fill('Accendi PC');
    await expect(dock.getByRole('option', { name: /Accendi PC/ })).toHaveCount(0);

    await field.fill('Avvia Pomodoro');
    await expect(dock.getByRole('option', { name: /Avvia Pomodoro/ })).toHaveCount(1);
  });

  test('C5: Sistema shows Server panel with PC peer row, skew badge at +10s/+1s, and PC panel switching live', async ({
    page,
    pc,
  }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto('/desk/system');

    const serverPanel = page.getByRole('region', { name: 'Server', exact: true });
    const pcPanel = page.getByRole('region', { name: 'PC', exact: true });
    const pcRow = serverPanel.getByRole('group', { name: 'PC', exact: true });

    await expect(serverPanel).toBeVisible();
    await expect(pcPanel).toBeVisible();
    await expect(serverPanel.getByRole('group', { name: 'Nodo primario', exact: true })).toBeVisible();
    await expect(pcRow).toContainText(/^PC.*Acceso|Acceso/);
    await expect(pcRow.getByRole('status')).toHaveCount(0);
    await expect(pcPanel.getByRole('group', { name: 'Monitor secondario' })).toBeVisible();

    // Skew +10 s triggers warning badge; +1 s clears it.
    await setNode(pc, { skewMs: 10_000 });
    await expect(pcRow.getByText('Orologio sfasato')).toBeVisible();

    await setNode(pc, { skewMs: 1_000 });
    await expect(pcRow.getByText('Orologio sfasato')).toHaveCount(0);

    // Offline replaces the right PC panel with PcOffNote and updates the PC row in Server panel to Spento.
    await setNode(pc, { online: false });
    await expect(pcRow).toContainText(/Spento/);
    await expect(pcPanel.getByText('PC spento')).toBeVisible();
  });

  test('A3: with the PC off a question from the bar waits in the panel composer, with the reason', async ({
    page,
    pc,
  }) => {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
    try {
      await setNode(pc, { online: false });
      await page.goto('/desk');
      const dock = page.getByRole('complementary', { name: /^Dock: / });
      await dock.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' }).click();
      await dock.getByRole('combobox', { name: 'Chiedi o esegui' }).fill('aggiungi nota spesa');
      await dock.getByRole('option', { name: 'Chiedi a Hub: «aggiungi nota spesa»' }).click();
      const panel = page.getByRole('complementary', { name: 'Assistente' });
      await expect(panel.getByText('Il PC è spento: le risposte usano il suo modello.')).toBeVisible();
      await expect(panel.getByPlaceholder('Chiedi a Hub')).toHaveValue('aggiungi nota spesa');
      await expect(panel.getByText(/Peer node offline|PRECONDITION/)).toHaveCount(0);
    } finally {
      await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: false } });
    }
  });

  test('A3: a question from the bar is not sent before Hub knows whether the PC is on', async ({ page, pc }) => {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled: true } });
    await setNode(pc, { online: false });
    // The state of the PC comes over the socket: held here, while the conversation has already been read over HTTP.
    const sockets = await controlSockets(page);
    await page.addInitScript(() => {
      window.hubSockets.offline = true;
    });
    const conversation = page.waitForResponse((response) => response.url().includes('assistant.conversation'));
    await page.goto('/desk');
    await conversation;
    const dock = page.getByRole('complementary', { name: /^Dock: / });
    await dock.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' }).click();
    await dock.getByRole('combobox', { name: 'Chiedi o esegui' }).fill('aggiungi nota spesa');
    await dock.getByRole('option', { name: 'Chiedi a Hub: «aggiungi nota spesa»' }).click();
    const composer = page.getByRole('complementary', { name: 'Assistente' }).getByPlaceholder('Chiedi a Hub');
    await expect(composer).toHaveValue('aggiungi nota spesa');
    await sockets.restore();
    await expect(page.getByText('Il PC è spento: le risposte usano il suo modello.')).toBeVisible({ timeout: 15_000 });
    await expect(composer).toHaveValue('aggiungi nota spesa');
  });

  test('B3/B4: Sistema shows Copia del server only on secondary and pulls primary snapshot on backup.run', async ({
    page,
    pc,
  }) => {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk/system');

    const serverPanel = page.getByRole('region', { name: 'Server', exact: true });
    const backupRow = serverPanel.getByRole('group', { name: 'Backup', exact: true });
    await expect(backupRow).toBeVisible();
    await expect(backupRow).not.toContainText('Copia del server');

    const fakeNodeRaw: unknown = await (await pc.get(`${SERVER_URL}/__fake/node`)).json();
    const secondaryUrl =
      isRecord(fakeNodeRaw) && typeof fakeNodeRaw.secondaryUrl === 'string' ? fakeNodeRaw.secondaryUrl : '';
    expect(secondaryUrl).not.toBe('');

    const parseJsonRecord = (raw: string | null): Record<string, unknown> => {
      if (!raw) return {};
      const parsed: unknown = JSON.parse(raw);
      return isRecord(parsed) ? parsed : {};
    };

    await page.route('**/trpc/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const prefix = '/trpc/';
      const idx = url.pathname.indexOf(prefix);
      const procs =
        idx >= 0
          ? url.pathname
              .slice(idx + prefix.length)
              .split(',')
              .filter(Boolean)
          : [];
      if (!procs.some((proc) => proc === 'backup.state' || proc === 'backup.run')) {
        await route.continue();
        return;
      }
      const isBatch = url.searchParams.get('batch') === '1';
      const rawQueryInput = url.searchParams.get('input');
      const queryInputs = isBatch ? parseJsonRecord(rawQueryInput) : {};
      const singleQueryInput: unknown = !isBatch && rawQueryInput ? JSON.parse(rawQueryInput) : undefined;
      const bodyRaw = request.postData();
      const bodyInputs = isBatch ? parseJsonRecord(bodyRaw) : {};
      const singlePostInput: unknown = !isBatch && bodyRaw ? JSON.parse(bodyRaw) : undefined;
      const results: unknown[] = [];
      for (let i = 0; i < procs.length; i++) {
        const proc = procs[i];
        const onSecondary = proc === 'backup.state' || proc === 'backup.run';
        const target = onSecondary ? `${secondaryUrl}/trpc/${proc}` : `/trpc/${proc}`;
        const headers = onSecondary
          ? { host: 'localhost', ...(request.method() === 'POST' ? { 'content-type': 'application/json' } : {}) }
          : request.method() === 'POST'
            ? { 'content-type': 'application/json' }
            : undefined;
        const key = String(i);
        if (request.method() === 'GET') {
          const singleInput = isBatch ? queryInputs[key] : singleQueryInput;
          const query = isBatch
            ? `?batch=1${singleInput !== undefined ? `&input=${encodeURIComponent(JSON.stringify({ '0': singleInput }))}` : ''}`
            : singleInput !== undefined
              ? `?input=${encodeURIComponent(JSON.stringify(singleInput))}`
              : '';
          const upstream = await pc.get(`${target}${query}`, headers ? { headers } : undefined);
          expect(upstream.ok()).toBe(true);
          const payload: unknown = await upstream.json();
          results.push(isBatch && Array.isArray(payload) ? payload[0] : payload);
        } else {
          const singleBody = isBatch ? bodyInputs[key] : singlePostInput;
          const upstream = await pc.post(`${target}${isBatch ? '?batch=1' : ''}`, {
            headers,
            data: isBatch ? { '0': singleBody ?? {} } : singleBody,
          });
          expect(upstream.ok()).toBe(true);
          const payload: unknown = await upstream.json();
          results.push(isBatch && Array.isArray(payload) ? payload[0] : payload);
        }
      }
      await route.fulfill({ json: isBatch ? results : results[0] });
    });

    await page.reload();
    await expect(backupRow).toContainText('Copia del server: mai');
    await backupRow.getByRole('button', { name: 'Esegui backup' }).click();
    await expect(backupRow).toContainText('Copia del server: adesso');
  });

  test('D1/D2: Desk shows calm fallback banner and dismissible both-wrote notice', async ({ page, pc }) => {
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk');

    const replicaAt = Date.UTC(2026, 11, 8, 10, 30, 0);
    const resFallback = await pc.post(`${SERVER_URL}/__fake/node`, {
      data: { fallback: { since: Date.UTC(2026, 11, 8, 11, 0, 0), replicaAt } },
    });
    expect(resFallback.ok()).toBe(true);

    const banner = page.getByText(/Server non raggiungibile: lavori sulla copia del \d{2}:\d{2}/);
    await expect(banner).toBeVisible();

    const clearFallback = await pc.post(`${SERVER_URL}/__fake/node`, { data: { fallback: null } });
    expect(clearFallback.ok()).toBe(true);
    await expect(banner).toHaveCount(0);

    const resNotice = await pc.post(`${SERVER_URL}/__fake/node`, {
      data: {
        fallbackNotice: {
          backupDate: '2026-12-08',
          backupFolder: '2026-12-08-fallback',
          at: Date.UTC(2026, 11, 8, 12, 0, 0),
        },
      },
    });
    expect(resNotice.ok()).toBe(true);

    const notice = page.getByText(
      "Il server era cambiato: le modifiche fatte durante l'interruzione sono nella copia del 2026-12-08",
    );
    await expect(notice).toBeVisible();
    await page.getByRole('button', { name: 'Chiudi' }).click();
    await expect(notice).toHaveCount(0);

    const stateRes = await pc.get('/trpc/nodes.state');
    expect(stateRes.ok()).toBe(true);
    const stateBody: unknown = await stateRes.json();
    expect(isRecord(stateBody) && isRecord(stateBody.result) && isRecord(stateBody.result.data)).toBe(true);
    if (isRecord(stateBody) && isRecord(stateBody.result) && isRecord(stateBody.result.data)) {
      expect(stateBody.result.data.fallbackNotice).toBeUndefined();
    }
  });

  test('B-T7: secondary settings shows primary-only modules as running on the server', async ({ page, pc }) => {
    await page.setViewportSize({ width: 3840, height: 2160 });
    // A linked secondary redirects /desk to the primary (194 D1), so check its own Desk with the link off.
    expect((await pc.post(`${SERVER_URL}/__fake/node`, { data: { unlinked: true } })).ok()).toBe(true);
    try {
      const fakeNodeRaw: unknown = await (await pc.get(`${SERVER_URL}/__fake/node`)).json();
      const secondaryUrl =
        isRecord(fakeNodeRaw) && typeof fakeNodeRaw.secondaryUrl === 'string' ? fakeNodeRaw.secondaryUrl : '';
      expect(secondaryUrl).not.toBe('');

      const targetUrl = new URL('/desk/settings/notes', secondaryUrl);
      targetUrl.hostname = 'localhost';
      await page.goto(targetUrl.toString());
      // The fake secondary has no config file, so only the module list (not a module page) can load here.
      await expect(page.getByRole('link', { name: /Post-it.*Gira sul server/ })).toBeVisible({ timeout: 15_000 });
    } finally {
      await pc.post(`${SERVER_URL}/__fake/node`, { data: { unlinked: false } });
    }
  });
});
