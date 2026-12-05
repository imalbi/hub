import type { APIRequestContext } from '@playwright/test';
import { dockOf } from './dock.ts';
import { expect, test } from './fixtures.ts';
import { PC_URL, SERVER_URL } from './hosts.ts';

const RESTARTED = { timeout: 30_000 };
const EXPECTED_HEX = `${'ff'.repeat(6)}${'00005e005301'.repeat(16)}`;
const TEST_TARGETS = {
  'pc-main': {
    mac: '00:00:5e:00:53:01',
    broadcast: '192.0.2.255',
  },
};

type FakePacket = { packetHex: string; port: number; address: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

async function readTargets(pc: APIRequestContext): Promise<string[] | null> {
  const res = await pc.get('/trpc/wake.targets');
  if (!res.ok()) return null;
  const body: unknown = await res.json();
  if (!isRecord(body) || !isRecord(body.result) || !Array.isArray(body.result.data)) return null;
  return body.result.data.filter((item): item is string => typeof item === 'string');
}

async function setTargets(pc: APIRequestContext, targets: Record<string, { mac: string; broadcast?: string }>) {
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

async function clearPackets(pc: APIRequestContext) {
  const res = await pc.post(`${SERVER_URL}/__fake/wake`, { data: { clear: true } });
  expect(res.ok()).toBe(true);
}

async function readPackets(pc: APIRequestContext): Promise<FakePacket[]> {
  const res = await pc.get(`${SERVER_URL}/__fake/wake`);
  expect(res.ok()).toBe(true);
  const body: unknown = await res.json();
  if (!isRecord(body) || !Array.isArray(body.packets)) return [];
  return body.packets.flatMap((packet): FakePacket[] =>
    isRecord(packet) &&
    typeof packet.packetHex === 'string' &&
    typeof packet.port === 'number' &&
    typeof packet.address === 'string'
      ? [{ packetHex: packet.packetHex, port: packet.port, address: packet.address }]
      : [],
  );
}

test.describe('Wake-on-LAN', () => {
  test.afterAll(async ({ pc }) => {
    await setTargets(pc, {});
  });

  test('hides the Deck tile when no wake targets are configured', async ({ pc, page }) => {
    await setTargets(pc, {});
    await page.goto('/deck');
    await expect(page.getByRole('button', { name: /Hub:/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Accendi PC/ })).toHaveCount(0);
  });

  test('sends a Wake-on-LAN packet from the Deck tile and shows confirmation toast', async ({ pc, page }) => {
    await setTargets(pc, TEST_TARGETS);
    await clearPackets(pc);

    await page.goto('/deck');
    const tile = page.getByRole('button', { name: 'Accendi PC: Invia segnale' });
    await expect(tile).toBeVisible();
    await expect(tile).toBeEnabled();

    await tile.click();
    await expect(page.getByText('Segnale di accensione inviato')).toBeVisible();

    await expect.poll(async () => (await readPackets(pc)).length).toBe(1);
    const [packet] = await readPackets(pc);
    expect(packet).toEqual({
      packetHex: EXPECTED_HEX,
      port: 9,
      address: '192.0.2.255',
    });
  });

  test('sends a Wake-on-LAN packet from the Desk command palette', async ({ browser, pc }) => {
    await setTargets(pc, TEST_TARGETS);
    await clearPackets(pc);

    const context = await browser.newContext({ baseURL: PC_URL, viewport: { width: 1920, height: 1080 } });
    try {
      const desk = await context.newPage();
      await desk.goto('/desk');
      await expect(desk.getByRole('button', { name: 'Modifica', exact: true })).toBeVisible();
      await desk.keyboard.press('Control+k');
      const palette = dockOf(desk);
      const search = palette.getByRole('combobox', { name: 'Chiedi o esegui' });
      await expect(search).toBeVisible();
      await search.fill('Accendi PC');
      await palette.getByRole('option', { name: /Accendi PC/ }).click();

      await palette.getByRole('button', { name: /target/i }).click();
      await desk.getByRole('option', { name: 'pc-main' }).click();
      await palette.getByRole('button', { name: 'Esegui', exact: true }).click();

      await expect.poll(async () => (await readPackets(pc)).length).toBe(1);
      const [packet] = await readPackets(pc);
      expect(packet).toEqual({
        packetHex: EXPECTED_HEX,
        port: 9,
        address: '192.0.2.255',
      });
    } finally {
      await context.close();
    }
  });
});
