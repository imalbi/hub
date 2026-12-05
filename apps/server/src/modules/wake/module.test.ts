import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { emptyConfig, type Config } from '../../core/config.ts';
import { buildServer } from '../../server.ts';
import { createFakeDesktop } from '../../testing/fake-desktop.ts';
import type { SendUdp, WakeTarget } from './wol.ts';

process.env.NODE_ENV = 'test';

const LAN = '192.0.2.20';

type SentPacket = { packet: Buffer; port: number; address: string };

const envelope = z.object({
  result: z.object({ data: z.unknown().optional() }).optional(),
  error: z.object({ data: z.object({ code: z.string() }) }).optional(),
});

function createWakeServer(wakeTargets: Record<string, WakeTarget> = {}, role: 'standalone' | 'primary' = 'standalone') {
  const sent: SentPacket[] = [];
  const sendUdp: SendUdp = async (packet, port, address) => {
    sent.push({ packet: Buffer.from(packet), port, address });
  };
  const config: Config = {
    ...emptyConfig,
    server: { ...emptyConfig.server, role, wakeTargets },
  };
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), sendUdp },
    config,
  });
  return { app, sent };
}

async function call(
  app: ReturnType<typeof buildServer>,
  method: 'GET' | 'POST',
  path: string,
  options: { input?: unknown; remoteAddress?: string; token?: string } = {},
) {
  const res = await app.inject({
    method,
    url: `/trpc/${path}`,
    remoteAddress: options.remoteAddress,
    headers: {
      'content-type': 'application/json',
      ...(options.token && { authorization: `Bearer ${options.token}` }),
    },
    payload: method === 'POST' ? JSON.stringify(options.input ?? {}) : undefined,
  });
  const body = envelope.parse(res.json());
  return { status: res.statusCode, data: body.result?.data, code: body.error?.data.code };
}

async function pairDeckToken(app: ReturnType<typeof buildServer>) {
  const created = z
    .object({ code: z.string() })
    .parse((await call(app, 'POST', 'pairing.createCode', { input: { scope: 'deck' } })).data);
  const redeemed = await call(app, 'POST', 'pairing.redeem', {
    input: { code: created.code, deviceName: 'Test Deck' },
    remoteAddress: LAN,
  });
  assert.equal(redeemed.status, 200);
  return z.object({ token: z.string() }).parse(redeemed.data).token;
}

void test('wake.send sends byte-exact magic packet on port 9 to default and custom broadcast', async (t) => {
  const { app, sent } = createWakeServer({
    'pc-main': { mac: '00:00:5e:00:53:01', broadcast: '255.255.255.255' },
    'pc-lab': { mac: '00-00-5e-00-53-02', broadcast: '192.0.2.255' },
  });
  t.after(() => app.close());

  const first = await call(app, 'POST', 'wake.send', { input: { target: 'pc-main' } });
  assert.equal(first.status, 200);
  assert.deepEqual(first.data, { target: 'pc-main' });

  const second = await call(app, 'POST', 'wake.send', { input: { target: 'pc-lab' } });
  assert.equal(second.status, 200);
  assert.deepEqual(second.data, { target: 'pc-lab' });

  assert.equal(sent.length, 2);
  assert.equal(sent[0]?.port, 9);
  assert.equal(sent[0]?.address, '255.255.255.255');
  assert.deepEqual(sent[0]?.packet, Buffer.from('ffffffffffff' + '00005e005301'.repeat(16), 'hex'));
  assert.equal(sent[1]?.port, 9);
  assert.equal(sent[1]?.address, '192.0.2.255');
  assert.deepEqual(sent[1]?.packet, Buffer.from('ffffffffffff' + '00005e005302'.repeat(16), 'hex'));
});

void test('wake.send refuses unknown target both when configured and when empty', async (t) => {
  const withTarget = createWakeServer({ 'pc-main': { mac: '00:00:5e:00:53:01', broadcast: '255.255.255.255' } });
  t.after(() => withTarget.app.close());

  const badConfigured = await call(withTarget.app, 'POST', 'wake.send', { input: { target: 'pc-other' } });
  assert.equal(badConfigured.code, 'BAD_REQUEST');
  assert.equal(withTarget.sent.length, 0);

  const empty = createWakeServer({});
  t.after(() => empty.app.close());

  const badEmpty = await call(empty.app, 'POST', 'wake.send', { input: { target: 'pc-main' } });
  assert.equal(badEmpty.code, 'PRECONDITION_FAILED');
  assert.equal(empty.sent.length, 0);
});

void test('wake.targets exposes target names only and registry.list hides wake.send when empty', async (t) => {
  const withTarget = createWakeServer({ 'pc-main': { mac: '00:00:5e:00:53:01', broadcast: '192.0.2.255' } });
  t.after(() => withTarget.app.close());

  const targets = await call(withTarget.app, 'GET', 'wake.targets');
  assert.deepEqual(targets.data, ['pc-main']);

  const actionsWith = z
    .array(z.object({ path: z.string() }))
    .parse((await call(withTarget.app, 'GET', 'registry.list')).data);
  assert.equal(
    actionsWith.some((action) => action.path === 'wake.send'),
    true,
  );

  const empty = createWakeServer({});
  t.after(() => empty.app.close());
  assert.deepEqual((await call(empty.app, 'GET', 'wake.targets')).data, []);

  const actionsEmpty = z
    .array(z.object({ path: z.string() }))
    .parse((await call(empty.app, 'GET', 'registry.list')).data);
  assert.equal(
    actionsEmpty.some((action) => action.path === 'wake.send'),
    false,
  );
});

void test('wake stays on in primary role, accepts paired deck token, and rejects anonymous caller', async (t) => {
  const { app, sent } = createWakeServer(
    { 'pc-main': { mac: '00:00:5e:00:53:01', broadcast: '192.0.2.255' } },
    'primary',
  );
  t.after(() => app.close());

  const modules = z
    .array(z.object({ name: z.string(), status: z.string() }))
    .parse((await call(app, 'GET', 'settings.modules')).data);
  assert.equal(modules.find((entry) => entry.name === 'wake')?.status, 'on');

  const anon = await call(app, 'POST', 'wake.send', { input: { target: 'pc-main' }, remoteAddress: LAN });
  assert.equal(anon.code, 'UNAUTHORIZED');
  assert.equal(sent.length, 0);

  const deckToken = await pairDeckToken(app);
  const deckCall = await call(app, 'POST', 'wake.send', {
    input: { target: 'pc-main' },
    remoteAddress: LAN,
    token: deckToken,
  });
  assert.equal(deckCall.status, 200);
  assert.equal(sent.length, 1);
});
