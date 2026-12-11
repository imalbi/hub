import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { openDb } from '../db/index.ts';
import { devices, pushSubscriptions, pushVapid } from '../db/schema.ts';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { createDeviceSockets } from './auth.ts';
import { emptyConfig } from './config.ts';
import { createConfirmations } from './confirmations.ts';
import { createFiles } from './files.ts';
import { createInbox, scopeInboxWriter, type Inbox } from './inbox.ts';
import { createJobRunner } from './jobs.ts';
import { streamSpawn } from './exec.ts';
import { PUSH_ENDPOINT_MAX, createPush, createPushRouter, resolveVapidSubject, type PushService } from './push.ts';

process.env.NODE_ENV = 'test';

const rawEnvelopeSchema = z.object({ result: z.object({ data: z.unknown() }) });

function trpcData<T extends z.ZodTypeAny>(res: { statusCode: number; json: () => unknown }, schema: T): z.infer<T> {
  assert.equal(res.statusCode, 200, `Expected 200, got ${res.statusCode}: ${JSON.stringify(res.json())}`);
  return schema.parse(rawEnvelopeSchema.parse(res.json()).result.data);
}

function generateTestSubscription(endpoint: string) {
  const ecdh = crypto.createECDH('prime256v1');
  const publicKey = ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    ecdh,
    publicKey,
    auth,
    input: {
      endpoint,
      keys: {
        p256dh: publicKey.toString('base64url'),
        auth: auth.toString('base64url'),
      },
    },
  };
}

/** Decrypts an RFC 8291 (aes128gcm) Web Push payload using the recipient subscription keys. */
function decryptAes128GcmPayload(
  body: Uint8Array,
  recipient: { ecdh: crypto.ECDH; publicKey: Buffer; auth: Buffer },
): unknown {
  const buf = Buffer.from(body);
  const salt = buf.subarray(0, 16);
  const idLen = buf.readUInt8(20);
  const senderPublicKey = buf.subarray(21, 21 + idLen);
  const encrypted = buf.subarray(21 + idLen);
  const ciphertext = encrypted.subarray(0, encrypted.length - 16);
  const authTag = encrypted.subarray(encrypted.length - 16);

  const sharedSecret = recipient.ecdh.computeSecret(senderPublicKey);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), recipient.publicKey, senderPublicKey]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, recipient.auth, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));

  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  let end = decrypted.length;
  while (end > 0 && decrypted[end - 1] === 0) end -= 1;
  assert.equal(decrypted[end - 1], 2, 'Expected RFC 8291 final delimiter byte 0x02');
  return JSON.parse(decrypted.subarray(0, end - 1).toString('utf8'));
}

async function pairDevice(
  app: ReturnType<typeof buildServer>,
  options: { scope?: 'deck' | 'owner-desk'; deviceName: string; remoteAddress: string },
) {
  const code = trpcData(
    await app.inject({
      method: 'POST',
      url: '/trpc/pairing.createCode',
      payload: options.scope ? { scope: options.scope } : {},
    }),
    z.object({ code: z.string() }),
  ).code;
  const { token } = trpcData(
    await app.inject({
      method: 'POST',
      url: '/trpc/pairing.redeem',
      remoteAddress: options.remoteAddress,
      payload: { code, deviceName: options.deviceName },
    }),
    z.object({ token: z.string() }),
  );
  const deviceList = trpcData(
    await app.inject({ method: 'GET', url: '/trpc/devices.list' }),
    z.array(z.object({ id: z.number(), name: z.string() })),
  );
  const match = deviceList.find((item) => item.name === options.deviceName);
  assert.ok(match, `Paired device ${options.deviceName} not found in devices.list`);
  return { deviceId: match.id, token };
}

void test('C1: resolveVapidSubject uses non-loopback https origin and falls back without personal data', () => {
  assert.equal(resolveVapidSubject(['http://localhost:5173', 'https://127.0.0.1:4180']), 'mailto:hub@example.com');
  assert.equal(resolveVapidSubject(['https://hub.example.test/app']), 'https://hub.example.test');
});

void test('C1: VAPID keys generate once on first need and persist across db reopen', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-push-vapid-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'hub.db');

  const db1 = openDb(dbPath);
  const push1 = createPush({ db: db1 });
  const key1 = push1.getPublicKey();
  assert.ok(key1.length > 20);
  assert.equal(push1.getPublicKey(), key1);
  const row1 = db1.select().from(pushVapid).where(eq(pushVapid.id, 1)).get();
  assert.ok(row1);
  assert.equal(row1.publicKey, key1);
  push1.close();
  db1.$client.close();

  const db2 = openDb(dbPath);
  t.after(() => db2.$client.close());
  const push2 = createPush({ db: db2 });
  assert.equal(push2.getPublicKey(), key1);
  push2.close();
});

void test('C1: subscribe/unsubscribe/status scope to calling owner-desk device, refuse deck/agent, revoke deletes subscriptions', async (t) => {
  const sentEndpoints: string[] = [];
  let inboxRef: Inbox | undefined;
  let pushRef: PushService | undefined;
  const app = buildServer({
    dbPath: ':memory:',
    deps: {
      run: createFakeDesktop(),
      fetch: async (input) => {
        sentEndpoints.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        return new Response(null, { status: 201 });
      },
      onInbox: (instance) => {
        inboxRef = instance;
      },
      onPush: (instance) => {
        pushRef = instance;
      },
    },
  });
  t.after(() => app.close());
  await app.ready();
  assert.ok(inboxRef);
  assert.ok(pushRef);

  const ownerA = await pairDevice(app, {
    scope: 'owner-desk',
    deviceName: 'Owner Phone A',
    remoteAddress: '192.0.2.31',
  });
  const ownerB = await pairDevice(app, {
    scope: 'owner-desk',
    deviceName: 'Owner Phone B',
    remoteAddress: '192.0.2.32',
  });
  const deck = await pairDevice(app, {
    scope: 'deck',
    deviceName: 'Deck Phone',
    remoteAddress: '192.0.2.33',
  });
  const agentToken = trpcData(
    await app.inject({ method: 'POST', url: '/trpc/agents.create', payload: { name: 'External Agent' } }),
    z.object({ token: z.string() }),
  ).token;

  // Deck device is forbidden on all push routes.
  for (const [method, url, payload] of [
    ['GET', '/trpc/push.publicKey', undefined],
    ['GET', '/trpc/push.status', undefined],
    ['POST', '/trpc/push.subscribe', generateTestSubscription('https://push.example.test/deck').input],
    ['POST', '/trpc/push.unsubscribe', {}],
  ] as const) {
    const res = await app.inject({
      method,
      url,
      remoteAddress: '192.0.2.33',
      headers: {
        authorization: `Bearer ${deck.token}`,
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
      ...(payload ? { payload } : {}),
    });
    assert.equal(res.statusCode, 403, `Expected 403 for deck on ${url}, got ${res.statusCode}`);
  }

  // Agent HTTP requests are rejected on non-loopback /trpc.
  const agentHttpRes = await app.inject({
    method: 'GET',
    url: '/trpc/push.publicKey',
    remoteAddress: '192.0.2.34',
    headers: { authorization: `Bearer ${agentToken}` },
  });
  assert.equal(agentHttpRes.statusCode, 401);

  // Public key works for owner-desk device and loopback.
  const pubKeyA = trpcData(
    await app.inject({
      method: 'GET',
      url: '/trpc/push.publicKey',
      remoteAddress: '192.0.2.31',
      headers: { authorization: `Bearer ${ownerA.token}` },
    }),
    z.object({ publicKey: z.string() }),
  ).publicKey;
  assert.ok(pubKeyA.length > 20);

  // Loopback status reports device: false and cannot subscribe without a device token.
  const loopbackStatus = trpcData(
    await app.inject({ method: 'GET', url: '/trpc/push.status' }),
    z.object({ device: z.boolean(), subscribed: z.boolean() }),
  );
  assert.deepEqual(loopbackStatus, { device: false, subscribed: false });

  const subA = generateTestSubscription('https://push.example.test/sub-a');
  const subB = generateTestSubscription('https://push.example.test/sub-b');

  const loopbackSubscribe = await app.inject({
    method: 'POST',
    url: '/trpc/push.subscribe',
    headers: { 'content-type': 'application/json' },
    payload: subA.input,
  });
  assert.equal(loopbackSubscribe.statusCode, 412);

  // Invalid endpoints fail zod validation.
  for (const badEndpoint of [
    'http://insecure.example.test/sub',
    'https://push.example.test/has space',
    `https://push.example.test/${'a'.repeat(PUSH_ENDPOINT_MAX)}`,
  ]) {
    const badRes = await app.inject({
      method: 'POST',
      url: '/trpc/push.subscribe',
      remoteAddress: '192.0.2.31',
      headers: { authorization: `Bearer ${ownerA.token}`, 'content-type': 'application/json' },
      payload: { ...subA.input, endpoint: badEndpoint },
    });
    assert.equal(badRes.statusCode, 400);
  }

  // Subscribe device A, check status isolation against device B.
  assert.deepEqual(
    trpcData(
      await app.inject({
        method: 'GET',
        url: '/trpc/push.status',
        remoteAddress: '192.0.2.31',
        headers: { authorization: `Bearer ${ownerA.token}` },
      }),
      z.object({ device: z.boolean(), subscribed: z.boolean() }),
    ),
    { device: true, subscribed: false },
  );

  trpcData(
    await app.inject({
      method: 'POST',
      url: '/trpc/push.subscribe',
      remoteAddress: '192.0.2.31',
      headers: { authorization: `Bearer ${ownerA.token}`, 'content-type': 'application/json' },
      payload: subA.input,
    }),
    z.object({ ok: z.literal(true) }),
  );

  assert.deepEqual(
    trpcData(
      await app.inject({
        method: 'GET',
        url: '/trpc/push.status',
        remoteAddress: '192.0.2.31',
        headers: { authorization: `Bearer ${ownerA.token}` },
      }),
      z.object({ device: z.boolean(), subscribed: z.boolean() }),
    ),
    { device: true, subscribed: true },
  );
  assert.deepEqual(
    trpcData(
      await app.inject({
        method: 'GET',
        url: '/trpc/push.status',
        remoteAddress: '192.0.2.32',
        headers: { authorization: `Bearer ${ownerB.token}` },
      }),
      z.object({ device: z.boolean(), subscribed: z.boolean() }),
    ),
    { device: true, subscribed: false },
  );

  // Device B cannot unsubscribe device A; subscribing B leaves A intact.
  trpcData(
    await app.inject({
      method: 'POST',
      url: '/trpc/push.subscribe',
      remoteAddress: '192.0.2.32',
      headers: { authorization: `Bearer ${ownerB.token}`, 'content-type': 'application/json' },
      payload: subB.input,
    }),
    z.object({ ok: z.literal(true) }),
  );
  trpcData(
    await app.inject({
      method: 'POST',
      url: '/trpc/push.unsubscribe',
      remoteAddress: '192.0.2.32',
      headers: { authorization: `Bearer ${ownerB.token}`, 'content-type': 'application/json' },
      payload: { endpoint: subA.input.endpoint },
    }),
    z.object({ ok: z.literal(true) }),
  );

  assert.deepEqual(
    trpcData(
      await app.inject({
        method: 'GET',
        url: '/trpc/push.status',
        remoteAddress: '192.0.2.31',
        headers: { authorization: `Bearer ${ownerA.token}` },
      }),
      z.object({ device: z.boolean(), subscribed: z.boolean() }),
    ),
    { device: true, subscribed: true },
  );
  assert.deepEqual(
    trpcData(
      await app.inject({
        method: 'GET',
        url: '/trpc/push.status',
        remoteAddress: '192.0.2.32',
        headers: { authorization: `Bearer ${ownerB.token}` },
      }),
      z.object({ device: z.boolean(), subscribed: z.boolean() }),
    ),
    { device: true, subscribed: true },
  );

  // Unsubscribe B normally, then revoke A and verify A's subscription cascade-deletes.
  trpcData(
    await app.inject({
      method: 'POST',
      url: '/trpc/push.unsubscribe',
      remoteAddress: '192.0.2.32',
      headers: { authorization: `Bearer ${ownerB.token}`, 'content-type': 'application/json' },
      payload: {},
    }),
    z.object({ ok: z.literal(true) }),
  );
  assert.deepEqual(
    trpcData(
      await app.inject({
        method: 'GET',
        url: '/trpc/push.status',
        remoteAddress: '192.0.2.32',
        headers: { authorization: `Bearer ${ownerB.token}` },
      }),
      z.object({ device: z.boolean(), subscribed: z.boolean() }),
    ),
    { device: true, subscribed: false },
  );

  const revokeRes = await app.inject({
    method: 'POST',
    url: '/trpc/devices.revoke',
    headers: { 'content-type': 'application/json' },
    payload: { id: ownerA.deviceId, confirmed: true },
  });
  assert.equal(revokeRes.statusCode, 200);
  const afterRevoke = await app.inject({
    method: 'GET',
    url: '/trpc/push.status',
    remoteAddress: '192.0.2.31',
    headers: { authorization: `Bearer ${ownerA.token}` },
  });
  assert.equal(afterRevoke.statusCode, 401);

  // After revoking A (and unsubscribing B), a new inbox item sends zero pushes because A's subscription cascade-deleted.
  inboxRef.write({ writer: 'brief', title: 'After revoke', summary: 'Should have no active subscriptions' });
  await pushRef.flush();
  assert.deepEqual(sentEndpoints, []);

  // Push stays out of registry.list and /mcp.
  const registry = trpcData(
    await app.inject({ method: 'GET', url: '/trpc/registry.list' }),
    z.array(z.object({ path: z.string() })),
  );
  assert.equal(
    registry.some((action) => action.path.startsWith('push.')),
    false,
  );
  const mcpTools = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  });
  assert.equal(mcpTools.statusCode, 200);
  assert.equal(mcpTools.body.includes('push.'), false);
});

void test('C1: direct agent caller and agentRequest context are forbidden on push procedures', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  const push = createPush({ db });
  t.after(async () => {
    push.close();
    jobs.close();
    await files.close();
    db.$client.close();
  });

  const routes = createPushRouter(push);
  const baseCtx = {
    db,
    files,
    jobs,
    config: emptyConfig,
    run: createFakeDesktop(),
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  };
  const agentCaller = routes.createCaller({
    ...baseCtx,
    client: { kind: 'agent', agentId: 1, name: 'Test' },
  });
  const approvedAgentCaller = routes.createCaller({
    ...baseCtx,
    client: { kind: 'loopback' },
    agentRequest: true,
  });

  const sub = generateTestSubscription('https://push.example.test/direct-agent').input;
  for (const caller of [agentCaller, approvedAgentCaller]) {
    await assert.rejects(caller.publicKey(), { code: 'FORBIDDEN' });
    await assert.rejects(caller.status(), { code: 'FORBIDDEN' });
    await assert.rejects(caller.subscribe(sub), { code: 'FORBIDDEN' });
    await assert.rejects(caller.unsubscribe(), { code: 'FORBIDDEN' });
  }
});

void test('C2: inbox writes push title+url only via deps.fetch, dedupe sends nothing, 410/404 removes subscription, failures never fail writes', async (t) => {
  const sent: Array<{ endpoint: string; body: Uint8Array }> = [];
  const nextStatusByEndpoint = new Map<string, number>();
  const failEndpoints = new Set<string>();
  const warnLogs: unknown[][] = [];
  let inboxRef: Inbox | undefined;
  let pushRef: PushService | undefined;

  const fakeFetch: typeof fetch = async (input, init) => {
    const endpoint = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (failEndpoints.has(endpoint)) {
      throw new Error('ECONNREFUSED');
    }
    const rawBody = init?.body;
    const body =
      rawBody instanceof Uint8Array ? rawBody : typeof rawBody === 'string' ? Buffer.from(rawBody) : Buffer.alloc(0);
    sent.push({ endpoint, body });
    const status = nextStatusByEndpoint.get(endpoint) ?? 201;
    return new Response(null, { status });
  };

  const app = buildServer({
    dbPath: ':memory:',
    deps: {
      run: createFakeDesktop(),
      fetch: fakeFetch,
      onInbox: (instance) => {
        inboxRef = instance;
      },
      onPush: (instance) => {
        pushRef = instance;
      },
    },
  });
  t.after(() => app.close());
  await app.ready();
  assert.ok(inboxRef);
  assert.ok(pushRef);

  const phone1 = await pairDevice(app, {
    scope: 'owner-desk',
    deviceName: 'Phone 1',
    remoteAddress: '192.0.2.41',
  });
  const phone2 = await pairDevice(app, {
    scope: 'owner-desk',
    deviceName: 'Phone 2',
    remoteAddress: '192.0.2.42',
  });

  const sub1 = generateTestSubscription('https://push.example.test/p1');
  const sub2 = generateTestSubscription('https://push.example.test/p2');

  for (const [device, sub, ip] of [
    [phone1, sub1, '192.0.2.41'],
    [phone2, sub2, '192.0.2.42'],
  ] as const) {
    trpcData(
      await app.inject({
        method: 'POST',
        url: '/trpc/push.subscribe',
        remoteAddress: ip,
        headers: { authorization: `Bearer ${device.token}`, 'content-type': 'application/json' },
        payload: sub.input,
      }),
      z.object({ ok: z.literal(true) }),
    );
  }

  // 1. New inbox write via scoped writer sends 1 encrypted payload per subscription with title + link only (never summary).
  const moduleWriter = scopeInboxWriter(inboxRef.writer, 'brief');
  const secretSummary = 'Private summary details that must never leave the server';
  const written = moduleWriter.write({
    title: 'Brief del giorno',
    summary: secretSummary,
    link: '/chat',
    dedupeKey: 'brief-2026-12-11',
  });
  assert.ok(written);
  await pushRef.flush();

  assert.equal(sent.length, 2);
  const first = sent[0];
  const second = sent[1];
  assert.ok(first && second);
  const msg1 = decryptAes128GcmPayload(first.body, sub1);
  const msg2 = decryptAes128GcmPayload(second.body, sub2);
  assert.deepEqual(msg1, { title: 'Brief del giorno', url: '/chat' });
  assert.deepEqual(msg2, { title: 'Brief del giorno', url: '/chat' });

  // 2. Duplicate dedupeKey returns null and triggers zero pushes.
  sent.length = 0;
  const dup = moduleWriter.write({
    title: 'Brief del giorno',
    summary: 'Duplicate',
    dedupeKey: 'brief-2026-12-11',
  });
  assert.equal(dup, null);
  await pushRef.flush();
  assert.equal(sent.length, 0);

  // 3. 410 removes only that subscription; network failure logs safely and never breaks the inbox write.
  nextStatusByEndpoint.set(sub1.input.endpoint, 410);
  failEndpoints.add(sub2.input.endpoint);

  // Patch warn spy cleanly on standalone createPush later; here verify buildServer write never throws on failure.
  const secondWrite = inboxRef.write({
    writer: 'calendar',
    title: 'Promemoria evento',
    summary: 'Riunione alle 15',
    link: '/desk',
  });
  assert.ok(secondWrite);
  await pushRef.flush();

  assert.deepEqual(
    trpcData(
      await app.inject({
        method: 'GET',
        url: '/trpc/push.status',
        remoteAddress: '192.0.2.41',
        headers: { authorization: `Bearer ${phone1.token}` },
      }),
      z.object({ device: z.boolean(), subscribed: z.boolean() }),
    ),
    { device: true, subscribed: false },
  );
  assert.deepEqual(
    trpcData(
      await app.inject({
        method: 'GET',
        url: '/trpc/push.status',
        remoteAddress: '192.0.2.42',
        headers: { authorization: `Bearer ${phone2.token}` },
      }),
      z.object({ device: z.boolean(), subscribed: z.boolean() }),
    ),
    { device: true, subscribed: true },
  );

  // Verify warn logs omit payload and 404 also removes subscription.
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const deviceRow = db
    .insert(devices)
    .values({
      name: 'Warn Test Phone',
      tokenHash: 'hash-warn-test',
      scope: 'owner-desk',
      createdAt: new Date(),
      lastSeenAt: new Date(),
    })
    .returning({ id: devices.id })
    .get();
  assert.ok(deviceRow);
  const sub3 = generateTestSubscription('https://push.example.test/p3');
  const pushWarnTest = createPush({
    db,
    log: {
      warn: (...args: unknown[]) => {
        warnLogs.push(args);
      },
    },
    fetch: async () => new Response(null, { status: 500 }),
  });
  t.after(() => pushWarnTest.close());
  pushWarnTest.subscribe(deviceRow.id, sub3.input);
  pushWarnTest.notify({ title: 'SecretTitle123', url: '/chat' });
  await pushWarnTest.flush();
  assert.equal(warnLogs.length, 1);
  assert.equal(JSON.stringify(warnLogs).includes('SecretTitle123'), false);

  const push404Test = createPush({
    db,
    fetch: async () => new Response(null, { status: 404 }),
  });
  t.after(() => push404Test.close());
  push404Test.notify({ title: 'Delete on 404', url: '/chat' });
  await push404Test.flush();
  assert.equal(db.select().from(pushSubscriptions).all().length, 0);
});

void test('C2: secondary node sends nothing; pending confirmation sends title and /chat link', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const deviceRow = db
    .insert(devices)
    .values({
      name: 'Secondary & Confirm Phone',
      tokenHash: 'hash-sec-confirm',
      scope: 'owner-desk',
      createdAt: new Date(),
      lastSeenAt: new Date(),
    })
    .returning({ id: devices.id })
    .get();
  assert.ok(deviceRow);
  const sub = generateTestSubscription('https://push.example.test/sec-confirm');

  // Secondary sends nothing on inbox writes or confirmation requests.
  const secondaryRequests: Uint8Array[] = [];
  const secondaryPush = createPush({
    db,
    role: 'secondary',
    sendRequest: async (req) => {
      if (req.body) secondaryRequests.push(req.body);
      return { status: 201 };
    },
  });
  t.after(() => secondaryPush.close());
  secondaryPush.subscribe(deviceRow.id, sub.input);

  const secondaryInbox = createInbox({
    db,
    onInsert: (item) => secondaryPush.notify({ title: item.title, url: item.link }),
  });
  const secondaryConfirmations = createConfirmations(Date.now, (entry) =>
    secondaryPush.notify({ title: `Conferma: ${entry.name} (${entry.action})`, url: '/chat' }),
  );
  const unsubSec = secondaryConfirmations.subscribe(() => {});
  t.after(unsubSec);

  secondaryInbox.write({ writer: 'brief', title: 'Replica brief', summary: 'Not sent from secondary' });
  secondaryConfirmations.request({
    agentId: 1,
    name: 'Assistente',
    action: 'lights.toggle',
    input: { secret: 'never-sent' },
    run: async () => 'ok',
  });
  await secondaryPush.flush();
  assert.equal(secondaryRequests.length, 0);

  // Primary/standalone sends confirmation request with title + /chat and never the action input.
  const primaryBodies: Uint8Array[] = [];
  const primaryPush = createPush({
    db,
    role: 'primary',
    sendRequest: async (req) => {
      if (req.body) primaryBodies.push(req.body);
      return { status: 201 };
    },
  });
  t.after(() => primaryPush.close());

  const primaryConfirmations = createConfirmations(Date.now, (entry) =>
    primaryPush.notify({ title: `Conferma: ${entry.name} (${entry.action})`, url: '/chat' }),
  );
  const unsubPrimary = primaryConfirmations.subscribe(() => {});
  t.after(unsubPrimary);

  const reqId = primaryConfirmations.request({
    agentId: 1,
    name: 'Assistente',
    action: 'lights.toggle',
    input: { room: 'private-bedroom' },
    run: async () => 'ok',
  });
  assert.ok(reqId);
  await primaryPush.flush();
  assert.equal(primaryBodies.length, 1);
  const primaryBody = primaryBodies[0];
  assert.ok(primaryBody);
  assert.deepEqual(decryptAes128GcmPayload(primaryBody, sub), {
    title: 'Conferma: Assistente (lights.toggle)',
    url: '/chat',
  });
});
