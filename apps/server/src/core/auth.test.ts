import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, mock, test } from 'node:test';
import { z } from 'zod';
import { isLoopbackPeer } from './auth.ts';
import { emptyConfig } from './config.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { buildServer } from '../server.ts';

process.env.NODE_ENV = 'test';

const LAN = '192.0.2.20';
// No `isLoopback` option: this is the server `index.ts` builds, so it proves the production default.
const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() } });
after(() => app.close());
afterEach(() => mock.timers.reset());

const envelope = z.object({
  result: z.object({ data: z.unknown().optional() }).optional(),
  error: z.object({ data: z.object({ code: z.string() }) }).optional(),
});
type Options = { input?: unknown; remoteAddress?: string; token?: string; headers?: Record<string, string> };

/** One tRPC call through `inject`; `remoteAddress` is the TCP peer, `127.0.0.1` unless said otherwise. */
async function call(method: 'GET' | 'POST', path: string, { input, remoteAddress, token, headers }: Options = {}) {
  const res = await app.inject({
    method,
    url: `/trpc/${path}`,
    remoteAddress,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    payload: method === 'POST' ? JSON.stringify(input ?? {}) : undefined,
  });
  const body = envelope.parse(res.json());
  return { status: res.statusCode, data: body.result?.data, code: body.error?.data.code };
}

async function pair(deviceName = 'Test phone', scope: 'deck' | 'owner-desk' = 'deck') {
  const created = z
    .object({ code: z.string(), scope: z.string() })
    .parse((await call('POST', 'pairing.createCode', { input: { scope } })).data);
  const redeemed = await call('POST', 'pairing.redeem', {
    input: { code: created.code, deviceName },
    remoteAddress: LAN,
  });
  assert.equal(redeemed.status, 200);
  return z.object({ token: z.string(), scope: z.string() }).parse(redeemed.data).token;
}

const deviceList = async () =>
  z
    .array(z.object({ id: z.number(), name: z.string(), lastSeenAt: z.number() }))
    .parse((await call('GET', 'devices.list')).data);

void test('a loopback peer needs no token for a protected procedure', async () => {
  assert.equal((await call('GET', 'health')).status, 200);
  assert.equal((await call('GET', 'health', { remoteAddress: '::1' })).status, 200);
});

const peer = (remoteAddress?: string) => ({ socket: { remoteAddress }, headers: {} });

void test('the real loopback check trusts the machine itself and nothing else', () => {
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1'])
    assert.equal(isLoopbackPeer(peer(address)), true, address);
  for (const address of [LAN, '0.0.0.0', '127.0.0.2.evil', '', undefined])
    assert.equal(isLoopbackPeer(peer(address)), false, String(address));
  // A header that claims to be the PC changes nothing.
  assert.equal(
    isLoopbackPeer({
      socket: { remoteAddress: LAN },
      headers: { host: 'localhost:4180', 'x-forwarded-for': '127.0.0.1' },
    }),
    false,
  );
});

void test('a LAN peer without a token is refused on a protected procedure', async () => {
  const res = await call('GET', 'health', { remoteAddress: LAN });
  assert.deepEqual([res.status, res.code], [401, 'UNAUTHORIZED']);
});

void test('a LAN peer cannot claim to be the PC through X-Forwarded-For', async () => {
  const res = await call('GET', 'health', { remoteAddress: LAN, headers: { 'x-forwarded-for': '127.0.0.1' } });
  assert.equal(res.status, 401);
});

void test('a paired device is trusted on the LAN, a made-up token is not', async () => {
  const token = await pair();
  assert.equal((await call('GET', 'health', { remoteAddress: LAN, token })).status, 200);
  assert.equal((await call('GET', 'health', { remoteAddress: LAN, token: 'not-a-token' })).status, 401);
});

void test('a revoked device is refused at once', async () => {
  const token = await pair('Revoked phone');
  const device = (await deviceList()).find((d) => d.name === 'Revoked phone');
  assert.ok(device);
  assert.equal((await call('POST', 'devices.revoke', { input: { id: device.id, confirmed: true } })).status, 200);
  assert.equal((await call('GET', 'health', { remoteAddress: LAN, token })).status, 401);
});

void test('device administration and codes are for the PC only', async () => {
  const token = await pair();
  for (const [method, path] of [
    ['GET', 'devices.list'],
    ['GET', 'devices.deckUrl'],
    ['GET', 'agents.localCalls'],
    ['GET', 'agents.localCallsToday'],
    ['POST', 'pairing.createCode'],
  ] as const) {
    assert.equal((await call(method, path, { remoteAddress: LAN, token })).code, 'FORBIDDEN', `${path} as a device`);
    assert.equal((await call(method, path, { remoteAddress: LAN })).code, 'UNAUTHORIZED', `${path} as anonymous`);
  }
});

const lastSeenOf = async (name: string) => (await deviceList()).find((d) => d.name === name)?.lastSeenAt;

void test('last seen is refreshed at most once a minute', async () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const token = await pair('Clocked phone');
  assert.equal(await lastSeenOf('Clocked phone'), 1_000_000);
  mock.timers.tick(30_000);
  await call('GET', 'health', { remoteAddress: LAN, token });
  assert.equal(await lastSeenOf('Clocked phone'), 1_000_000);
  mock.timers.tick(31_000);
  await call('GET', 'health', { remoteAddress: LAN, token });
  assert.equal(await lastSeenOf('Clocked phone'), 1_061_000);
});

const guess = (remoteAddress: string) =>
  call('POST', 'pairing.redeem', { input: { code: '000000', deviceName: 'Guesser' }, remoteAddress });

void test('five wrong codes from one address end in a 429 for the rest of the minute', async () => {
  for (let attempt = 0; attempt < 5; attempt++) assert.deepEqual((await guess('192.0.2.99')).code, 'BAD_REQUEST');
  const locked = await guess('192.0.2.99');
  assert.deepEqual([locked.status, locked.code], [429, 'TOO_MANY_REQUESTS']);
  // Another address still gets the plain answer.
  assert.equal((await guess('192.0.2.98')).code, 'BAD_REQUEST');
});

void test('redeeming returns the token once and the database keeps only its hash', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'hub-auth-')), 'hub.db');
  const own = buildServer({ dbPath, deps: { run: createFakeDesktop() } });
  const code = z.object({ code: z.string() }).parse(
    envelope.parse(
      (
        await own.inject({
          method: 'POST',
          url: '/trpc/pairing.createCode',
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        })
      ).json(),
    ).result?.data,
  ).code;
  const res = await own.inject({
    method: 'POST',
    url: '/trpc/pairing.redeem',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ code, deviceName: 'Hash phone' }),
  });
  const token = z.object({ token: z.string() }).parse(envelope.parse(res.json()).result?.data).token;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/); // 32 random bytes, base64url
  await own.close();

  const stored = new DatabaseSync(dbPath).prepare('SELECT * FROM devices').all();
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.['token_hash'], createHash('sha256').update(token).digest('hex'));
  assert.ok(!JSON.stringify(stored).includes(token));
});

void test('local MCP calls are listed for the PC and only the PC', async () => {
  const mcp = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    payload: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'media.playPause', arguments: {} },
    }),
  });
  assert.equal(mcp.statusCode, 200);
  const calls = z
    .array(z.object({ action: z.string(), agentId: z.null() }))
    .parse((await call('GET', 'agents.localCalls')).data);
  assert.equal(calls[0]?.action, 'media.playPause');
  assert.equal((await call('GET', 'agents.localCallsToday')).data, 1);
});

void test('a paired token expires at the default TTL on HTTP and file routes', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const token = await pair('Expiring phone');
  mock.timers.tick(90 * 86_400_000 - 1);
  assert.equal((await call('GET', 'health', { remoteAddress: LAN, token })).status, 200);
  mock.timers.tick(1);
  const expired = await call('GET', 'health', { remoteAddress: LAN, token });
  assert.deepEqual([expired.status, expired.code], [401, 'UNAUTHORIZED']);
  const file = await app.inject({
    url: '/files/missing',
    remoteAddress: LAN,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(file.statusCode, 401);
  assert.equal((await call('GET', 'health')).status, 200);
});

void test('device metadata shows expiry and the actual last peer, ignoring forwarded headers', async () => {
  const now = Date.now();
  mock.timers.enable({ apis: ['Date'], now });
  const token = await pair('Moving phone');
  await call('GET', 'health', { remoteAddress: '192.0.2.21', token, headers: { 'x-forwarded-for': '192.0.2.99' } });
  const list = z
    .array(z.object({ name: z.string(), scope: z.string(), lastSeenIp: z.string().nullable(), expiresAt: z.number() }))
    .parse((await call('GET', 'devices.list')).data);
  assert.deepEqual(
    list.find((device) => device.name === 'Moving phone'),
    { name: 'Moving phone', scope: 'deck', lastSeenIp: '192.0.2.21', expiresAt: now + 90 * 86_400_000 },
  );
});

void test('a configured device lifetime applies to HTTP authentication', async (t) => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const server = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop() },
    config: { ...emptyConfig, server: { ...emptyConfig.server, deviceTokenTtlDays: 1 } },
  });
  t.after(() => server.close());
  const code = z
    .object({ result: z.object({ data: z.object({ code: z.string() }) }) })
    .parse((await server.inject({ method: 'POST', url: '/trpc/pairing.createCode', payload: {} })).json()).result
    .data.code;
  const token = z.object({ result: z.object({ data: z.object({ token: z.string() }) }) }).parse(
    (
      await server.inject({
        method: 'POST',
        url: '/trpc/pairing.redeem',
        remoteAddress: LAN,
        payload: { code, deviceName: 'Short-lived phone' },
      })
    ).json(),
  ).result.data.token;
  const health = () =>
    server.inject({ url: '/trpc/health', remoteAddress: LAN, headers: { authorization: `Bearer ${token}` } });
  mock.timers.tick(86_400_000 - 1);
  assert.equal((await health()).statusCode, 200);
  mock.timers.tick(1);
  assert.equal((await health()).statusCode, 401);
});

void test('owner-desk scope grants owner procedures while blocking host-local ones, and deck stays forbidden', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-auth-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, '{}');
  const own = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop() },
    settings: { configPath, onRestart: () => {} },
  });
  t.after(() => own.close());

  async function ownCall(method: 'GET' | 'POST', path: string, { input, remoteAddress, token, headers }: Options = {}) {
    const res = await own.inject({
      method,
      url: `/trpc/${path}`,
      remoteAddress,
      headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
      payload: method === 'POST' ? JSON.stringify(input ?? {}) : undefined,
    });
    const body = envelope.parse(res.json());
    return { status: res.statusCode, data: body.result?.data, code: body.error?.data.code };
  }
  async function ownPair(deviceName: string, scope: 'deck' | 'owner-desk') {
    const created = z
      .object({ code: z.string(), scope: z.string() })
      .parse((await ownCall('POST', 'pairing.createCode', { input: { scope } })).data);
    const redeemed = await ownCall('POST', 'pairing.redeem', {
      input: { code: created.code, deviceName },
      remoteAddress: LAN,
    });
    assert.equal(redeemed.status, 200);
    return z.object({ token: z.string(), scope: z.string() }).parse(redeemed.data).token;
  }

  const deckToken = await ownPair('Deck phone', 'deck');
  const ownerToken = await ownPair('Owner browser', 'owner-desk');

  // Session endpoint identifies loopback, owner-desk, deck, and anonymous (even with forged X-Forwarded-For).
  assert.deepEqual((await ownCall('GET', 'pairing.session')).data, { kind: 'loopback' });
  assert.deepEqual((await ownCall('GET', 'pairing.session', { remoteAddress: LAN, token: ownerToken })).data, {
    kind: 'device',
    scope: 'owner-desk',
    pcAccess: false,
  });
  assert.deepEqual((await ownCall('GET', 'pairing.session', { remoteAddress: LAN, token: deckToken })).data, {
    kind: 'device',
    scope: 'deck',
    pcAccess: false,
  });
  assert.deepEqual(
    (await ownCall('GET', 'pairing.session', { remoteAddress: LAN, headers: { 'x-forwarded-for': '127.0.0.1' } })).data,
    { kind: 'anonymous' },
  );

  // Forged X-Forwarded-For with no token is UNAUTHORIZED on protected routes.
  const forged = await ownCall('GET', 'settings.core', {
    remoteAddress: LAN,
    headers: { 'x-forwarded-for': '127.0.0.1' },
  });
  assert.deepEqual([forged.status, forged.code], [401, 'UNAUTHORIZED']);

  // A deck token is FORBIDDEN on settings, pairing codes, devices, and calendar writes.
  assert.equal((await ownCall('GET', 'settings.core', { remoteAddress: LAN, token: deckToken })).code, 'FORBIDDEN');
  assert.equal(
    (await ownCall('POST', 'pairing.createCode', { remoteAddress: LAN, token: deckToken })).code,
    'FORBIDDEN',
  );
  assert.equal((await ownCall('GET', 'devices.list', { remoteAddress: LAN, token: deckToken })).code, 'FORBIDDEN');
  assert.equal(
    (
      await ownCall('POST', 'calendar.add', {
        remoteAddress: LAN,
        token: deckToken,
        input: { title: 'Blocked', day: '2026-12-05', kind: 'event' },
      })
    ).code,
    'FORBIDDEN',
  );

  // An owner-desk token succeeds on owner procedures (settings, deck code minting, devices, calendar writes, backup).
  assert.equal((await ownCall('GET', 'settings.core', { remoteAddress: LAN, token: ownerToken })).status, 200);
  const deckCodeFromOwner = await ownCall('POST', 'pairing.createCode', {
    remoteAddress: LAN,
    token: ownerToken,
  });
  assert.equal(deckCodeFromOwner.status, 200);
  assert.equal(z.object({ scope: z.string() }).parse(deckCodeFromOwner.data).scope, 'deck');
  const devices = await ownCall('GET', 'devices.list', { remoteAddress: LAN, token: ownerToken });
  assert.equal(devices.status, 200);
  assert.equal(
    z
      .array(z.object({ name: z.string(), scope: z.string() }))
      .parse(devices.data)
      .find((d) => d.name === 'Owner browser')?.scope,
    'owner-desk',
  );
  assert.equal(
    (
      await ownCall('POST', 'calendar.add', {
        remoteAddress: LAN,
        token: ownerToken,
        input: { title: 'Remote owner event', day: '2026-12-05', kind: 'event' },
      })
    ).status,
    200,
  );
  assert.equal((await ownCall('GET', 'backup.state', { remoteAddress: LAN, token: ownerToken })).status, 200);

  // An owner-desk token mints an owner-desk code (owner, 2026-12-14) but cannot call host-local procedures
  // (catalog changes, voice); it reads the catalog, told it cannot manage it.
  assert.equal(
    (
      await ownCall('POST', 'pairing.createCode', {
        remoteAddress: LAN,
        token: ownerToken,
        input: { scope: 'owner-desk' },
      })
    ).status,
    200,
  );
  const ownerCatalog = await ownCall('GET', 'catalog.state', { remoteAddress: LAN, token: ownerToken });
  assert.equal(ownerCatalog.status, 200);
  assert.equal(z.object({ canManage: z.boolean() }).parse(ownerCatalog.data).canManage, false);
  assert.equal(
    (
      await ownCall('POST', 'catalog.addSource', {
        remoteAddress: LAN,
        token: ownerToken,
        input: { url: 'https://example.com/org/repo.git' },
      })
    ).code,
    'FORBIDDEN',
  );
  assert.equal((await ownCall('GET', 'voice.state', { remoteAddress: LAN, token: ownerToken })).code, 'FORBIDDEN');

  // Loopback succeeds on host-local procedures.
  assert.equal((await ownCall('POST', 'pairing.createCode', { input: { scope: 'owner-desk' } })).status, 200);
  assert.equal((await ownCall('GET', 'catalog.state')).status, 200);
  assert.equal((await ownCall('GET', 'voice.state')).status, 200);
});

void test('existing device rows without an explicit scope read as deck', async (t) => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'hub-auth-legacy-')), 'hub.db');
  const rawToken = 'legacy-device-token';
  const tokenHash = createHash('sha256').update(rawToken).digest('hex');

  // Build once to run migrations, then insert a row omitting `scope` so SQLite uses DEFAULT 'deck'.
  const initial = buildServer({ dbPath, deps: { run: createFakeDesktop() } });
  await initial.close();

  const rawDb = new DatabaseSync(dbPath);
  const now = Date.now();
  rawDb
    .prepare('INSERT INTO devices (name, token_hash, created_at, last_seen_at, last_seen_ip) VALUES (?, ?, ?, ?, ?)')
    .run('Legacy phone', tokenHash, now, now, LAN);
  rawDb.close();

  const own = buildServer({ dbPath, deps: { run: createFakeDesktop() } });
  t.after(() => own.close());
  const listed = z
    .object({ result: z.object({ data: z.array(z.object({ name: z.string(), scope: z.string() })) }) })
    .parse((await own.inject({ method: 'GET', url: '/trpc/devices.list' })).json()).result.data;
  assert.equal(listed.find((d) => d.name === 'Legacy phone')?.scope, 'deck');

  const settingsRes = await own.inject({
    method: 'GET',
    url: '/trpc/settings.core',
    remoteAddress: LAN,
    headers: { authorization: `Bearer ${rawToken}` },
  });
  assert.equal(envelope.parse(settingsRes.json()).error?.data.code, 'FORBIDDEN');
});

void test('devices.list marks only the asking paired device as current', async (t) => {
  const own = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() } });
  t.after(() => own.close());
  const ownCall = async (
    method: 'GET' | 'POST',
    path: string,
    options: { input?: Record<string, unknown>; remoteAddress?: string; token?: string } = {},
  ) => {
    const res = await own.inject({
      method,
      url: `/trpc/${path}`,
      remoteAddress: options.remoteAddress ?? '127.0.0.1',
      headers: options.token ? { authorization: `Bearer ${options.token}` } : {},
      ...(options.input !== undefined && { payload: options.input }),
    });
    const parsed = envelope.parse(res.json());
    return { status: res.statusCode, data: parsed.result?.data };
  };
  const pairScoped = async (scope: 'deck' | 'owner-desk', deviceName: string) => {
    const created = z
      .object({ code: z.string() })
      .parse((await ownCall('POST', 'pairing.createCode', { input: { scope } })).data);
    const redeemed = await ownCall('POST', 'pairing.redeem', {
      remoteAddress: LAN,
      input: { code: created.code, deviceName },
    });
    assert.equal(redeemed.status, 200);
    return z.object({ token: z.string() }).parse(redeemed.data).token;
  };

  const ownerToken = await pairScoped('owner-desk', 'Asking phone');
  await pairScoped('deck', 'Other deck');
  const rowSchema = z.array(z.object({ name: z.string(), current: z.boolean() }));

  const asOwner = rowSchema.parse(
    (await ownCall('GET', 'devices.list', { remoteAddress: LAN, token: ownerToken })).data,
  );
  assert.deepEqual(
    asOwner.map(({ name, current }) => ({ name, current })),
    [
      { name: 'Asking phone', current: true },
      { name: 'Other deck', current: false },
    ],
  );

  const asLoopback = rowSchema.parse((await ownCall('GET', 'devices.list')).data);
  assert.deepEqual(
    asLoopback.map(({ name, current }) => ({ name, current })),
    [
      { name: 'Asking phone', current: false },
      { name: 'Other deck', current: false },
    ],
  );
});
