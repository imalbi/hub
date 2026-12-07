import { expect, test, type APIRequestContext } from './fixtures.ts';
import { DECK_STATE, PHONE_URL, SERVER_URL } from './hosts.ts';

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

test.describe('node-link visual baselines', () => {
  test.beforeEach(async ({ pc }) => {
    await setNode(pc, { online: true, skewMs: 0 });
  });

  test.afterEach(async ({ pc }) => {
    await setWakeTargets(pc, {});
    await setNode(pc, { online: true, skewMs: 0 });
  });

  test.afterAll(async ({ pc }) => {
    await setNode(pc, { reset: true });
  });

  test('C7: Deck offline tiles 375x812 matches the baseline', async ({ pc, browser }) => {
    await setWakeTargets(pc, TEST_TARGETS);
    await setNode(pc, { online: false });
    const context = await browser.newContext({
      baseURL: PHONE_URL,
      storageState: DECK_STATE,
      viewport: { width: 375, height: 812 },
      deviceScaleFactor: 3,
    });
    const page = await context.newPage();
    try {
      await page.goto('/deck');
      await expect(page.getByRole('button', { name: 'Audio: PC spento' })).toBeDisabled();
      await expect(page.getByRole('button', { name: /^Accendi PC:/ })).toBeEnabled();
      await page.evaluate(async () => {
        await document.fonts.ready;
      });
      await page.mouse.move(0, 0);
      await expect(page).toHaveScreenshot('deck-offline-tiles.png', { animations: 'disabled' });
    } finally {
      await context.close();
    }
  });

  test('C7: Desk Media offline 4K ink matches the baseline', async ({ page, pc }) => {
    await setWakeTargets(pc, TEST_TARGETS);
    await setNode(pc, { online: false });
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk/media');
    await expect(page.getByRole('heading', { name: 'PC spento' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Accendi PC' })).toBeEnabled();
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await page.mouse.move(0, 0);
    await expect(page).toHaveScreenshot('desk-media-offline-4k.png', { animations: 'disabled' });
  });

  test('C7: Sistema with PC row 4K ink matches the baseline', async ({ page, pc }) => {
    await setNode(pc, { online: true, skewMs: 0 });
    await page.setViewportSize({ width: 3840, height: 2160 });
    await page.goto('/desk/system');
    const serverPanel = page.getByRole('region', { name: 'Server', exact: true });
    await expect(serverPanel.getByRole('group', { name: 'PC', exact: true })).toContainText(/Acceso/);
    await expect(page.getByRole('region', { name: 'PC', exact: true })).toBeVisible();
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await page.mouse.move(0, 0);
    await expect(page).toHaveScreenshot('desk-system-node-4k.png', {
      animations: 'disabled',
      // Mask the live Server uptime and peer duration text so second-to-second clock drift does not flake pixel diff.
      mask: [
        serverPanel.getByRole('group', { name: 'Nodo primario', exact: true }),
        serverPanel.getByRole('group', { name: 'PC', exact: true }),
      ],
    });
  });
});
