import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { startNodePairFixture } from '../testing/node-pair-fixture.ts';
import { configSchema, emptyConfig, type Config } from './config.ts';
import { writeNodeTokenFile } from './node-token-file.ts';
import {
  fallbackDirPath,
  fallbackFilePath,
  fallbackNoticeFilePath,
  prepareServerBoot,
  restorePendingDirPath,
} from './replica-boot.ts';
import { serverOffSummary } from './replica-fallback.ts';
import { createReplicaSecondary } from './replica-secondary.ts';
import { RESTART_EXIT_CODE } from './settings-router.ts';
import { readServerPrivacy, serverPrivacyPath, writeServerPrivacy } from './server-privacy.ts';

process.env.NODE_ENV = 'test';

const trpcDataEnvelope = z.object({ result: z.object({ data: z.unknown().optional() }) });
const codeSchema = z.object({ code: z.string() });
const tokenSchema = z.object({ token: z.string() });
const agentsListSchema = z.array(z.object({ id: z.number(), name: z.string() }));
const nodesStateSchema = z.object({
  role: z.string(),
  peers: z.array(z.object({ nodeId: z.string(), online: z.boolean() })),
  fallback: z.object({ since: z.number(), replicaAt: z.number() }).optional(),
  fallbackNotice: z.object({ backupDate: z.string(), backupFolder: z.string(), at: z.number() }).optional(),
});

const inboxSchema = z.array(
  z.object({ title: z.string(), summary: z.string(), link: z.string().nullable(), outcome: z.string().nullable() }),
);

async function inboxItems(app: ReturnType<typeof buildServer>) {
  const res = await app.inject({ method: 'GET', url: '/trpc/inbox.list' });
  return inboxSchema.parse(trpcDataEnvelope.parse(res.json()).result.data);
}

/** Pairs an invented phone on the primary and subscribes it, so the copy on the PC can push to it. */
async function subscribePhone(app: ReturnType<typeof buildServer>) {
  const post = async (path: string, payload: object, headers: Record<string, string> = {}) => {
    // A LAN address, so the token is read as a device and not as the loopback owner.
    const remoteAddress = 'authorization' in headers ? '192.0.2.5' : '127.0.0.1';
    const res = await app.inject({ method: 'POST', url: `/trpc/${path}`, headers, payload, remoteAddress });
    assert.equal(res.statusCode, 200, path);
    return trpcDataEnvelope.parse(res.json()).result.data;
  };
  const { code } = codeSchema.parse(await post('pairing.createCode', { scope: 'owner-desk' }));
  const { token } = tokenSchema.parse(await post('pairing.redeem', { code, deviceName: 'Phone' }));
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  await post(
    'push.subscribe',
    {
      endpoint: 'https://push.example.test/phone',
      keys: { p256dh: ecdh.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') },
    },
    { authorization: `Bearer ${token}` },
  );
}

/** Real network for Hub itself, a counter for the push service. */
function countingFetch(sent: string[]): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith('https://push.example.test/')) return fetch(input, init);
    sent.push(url);
    return new Response(null, { status: 201 });
  };
}

void test('the outage sentence names the day only when it is not today', () => {
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour, 5).getTime();
  const sentence = (since: number, replicaAt: number) => serverOffSummary({ since, replicaAt }, new Date(at(25, 18)));
  assert.equal(
    sentence(at(25, 9), at(25, 8)),
    'Dalle 9:05 Hub gira sul PC con la copia delle 8:05. Controlla che il server sia acceso e collegato.',
  );
  assert.match(sentence(at(24, 23), at(8, 8)), /^Dalle 23:05 del 24 dicembre .* copia delle 8:05 dell'8 dicembre\./);
});

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 4000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function pairSecondaryToPrimary(primaryDb: string, primaryConfig: Config, tokenPath: string, nodeId = 'pc') {
  const bootstrap = buildServer({
    dbPath: primaryDb,
    deps: { run: createFakeDesktop(), buildId: 'test-build' },
    config: primaryConfig,
  });
  try {
    const codeRes = await bootstrap.inject({
      method: 'POST',
      url: '/trpc/pairing.createCode',
      headers: { 'content-type': 'application/json' },
      payload: { scope: 'node' },
    });
    const code = codeSchema.parse(trpcDataEnvelope.parse(codeRes.json()).result.data).code;
    const redeemRes = await bootstrap.inject({
      method: 'POST',
      url: '/trpc/pairing.redeemNode',
      headers: { 'content-type': 'application/json' },
      payload: { code, nodeId, name: 'PC' },
    });
    const token = tokenSchema.parse(trpcDataEnvelope.parse(redeemRes.json()).result.data).token;
    await writeNodeTokenFile(tokenPath, token);
    return token;
  } finally {
    await bootstrap.close();
  }
}

void test('POST /node/backup/restore auth matrix and tampered archive refusal', async (t) => {
  const pair = await startNodePairFixture(t);
  const nodeToken = (await readFile(join(pair.dir, 'node.token'), 'utf8')).trim();

  const agentToken = tokenSchema.parse((await pair.primaryCall('POST', 'agents.create', { name: 'probe' })).data).token;
  const deckCode = codeSchema.parse(
    (await pair.primaryCall('POST', 'pairing.createCode', { scope: 'deck' })).data,
  ).code;
  const deckToken = tokenSchema.parse(
    (await pair.primaryCall('POST', 'pairing.redeem', { code: deckCode, deviceName: 'Phone' })).data,
  ).token;
  const ownerCode = codeSchema.parse(
    (await pair.primaryCall('POST', 'pairing.createCode', { scope: 'owner-desk' })).data,
  ).code;
  const ownerToken = tokenSchema.parse(
    (await pair.primaryCall('POST', 'pairing.redeem', { code: ownerCode, deviceName: 'Desk' })).data,
  ).token;

  const payload = Buffer.from('corrupt-archive-bytes');
  const postRestore = (target: typeof pair.primary, headers: Record<string, string>) =>
    target.inject({
      method: 'POST',
      url: '/node/backup/restore',
      headers: { 'content-type': 'application/octet-stream', ...headers },
      payload,
    });

  // Missing, non-node tokens, and Origin-bearing requests all return 403.
  assert.equal((await postRestore(pair.primary, {})).statusCode, 403);
  assert.equal((await postRestore(pair.primary, { authorization: `Bearer ${deckToken}` })).statusCode, 403);
  assert.equal((await postRestore(pair.primary, { authorization: `Bearer ${ownerToken}` })).statusCode, 403);
  assert.equal((await postRestore(pair.primary, { authorization: `Bearer ${agentToken}` })).statusCode, 403);
  assert.equal(
    (await postRestore(pair.primary, { authorization: `Bearer ${nodeToken}`, origin: 'http://localhost:5173' }))
      .statusCode,
    403,
  );

  // Secondary and standalone do not expose the restore route (404).
  assert.equal((await postRestore(pair.secondary, { authorization: `Bearer ${nodeToken}` })).statusCode, 404);
  const standalone = buildServer({ dbPath: ':memory:' });
  t.after(() => standalone.close());
  assert.equal((await postRestore(standalone, { authorization: `Bearer ${nodeToken}` })).statusCode, 404);

  // Valid node token with tampered payload gets 400 and stages nothing.
  const tampered = await postRestore(pair.primary, { authorization: `Bearer ${nodeToken}` });
  assert.equal(tampered.statusCode, 400);
  assert.equal(existsSync(restorePendingDirPath(join(pair.dir, 'primary.db'))), false);
});

void test('fallback lifecycle: enter offline, write on PC, push back when primary returns unchanged, swap at boot', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-fallback-unchanged-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const primaryDir = join(root, 'primary');
  const secondaryDir = join(root, 'secondary');
  await mkdir(primaryDir, { recursive: true });
  await mkdir(secondaryDir, { recursive: true });

  const primaryDb = join(primaryDir, 'hub.db');
  const secondaryDb = join(secondaryDir, 'hub.db');
  const tokenPath = join(secondaryDir, 'node.token');
  const fixedNow = () => new Date(Date.UTC(2026, 11, 8, 12, 0, 0));

  const primaryConfig: Config = {
    ...emptyConfig,
    server: { ...emptyConfig.server, role: 'primary', nodeId: 'hub' },
  };
  await pairSecondaryToPrimary(primaryDb, primaryConfig, tokenPath);

  const primaryExitCodes: number[] = [];
  const startPrimary = async () => {
    const boot = await prepareServerBoot({ dbPath: primaryDb, config: primaryConfig, now: fixedNow });
    const app = buildServer({
      dbPath: boot.dbPath,
      config: boot.config,
      deps: {
        run: createFakeDesktop(),
        buildId: 'test-build',
        exit: (code) => {
          primaryExitCodes.push(code);
        },
        replicaNow: fixedNow,
      },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    assert.ok(addr && typeof addr === 'object');
    return { app, port: addr.port };
  };

  let primary = await startPrimary();
  t.after(async () => {
    await primary.app.close().catch(() => undefined);
  });

  // Create initial baseline record on primary.
  const baseAgentRes = await primary.app.inject({
    method: 'POST',
    url: '/trpc/agents.create',
    headers: { 'content-type': 'application/json' },
    payload: { name: 'baseline-agent' },
  });
  assert.equal(baseAgentRes.statusCode, 200);
  await subscribePhone(primary.app);
  const pushes: string[] = [];

  const secondaryConfig: Config = {
    ...emptyConfig,
    server: {
      ...emptyConfig.server,
      role: 'secondary',
      nodeId: 'pc',
      fallbackAfterMs: 1000,
      primary: { url: `http://127.0.0.1:${primary.port}`, tokenFile: tokenPath, reconnectMs: 1000 },
    },
  };

  const secondaryExitCodes: number[] = [];
  const boot1 = await prepareServerBoot({ dbPath: secondaryDb, config: secondaryConfig, now: fixedNow });
  let secondary = buildServer({
    dbPath: boot1.dbPath,
    config: boot1.config,
    fallback: boot1.fallback,
    fallbackNotice: boot1.fallbackNotice,
    deps: {
      run: createFakeDesktop(),
      buildId: 'test-build',
      fetch: countingFetch(pushes),
      exit: (code) => {
        secondaryExitCodes.push(code);
      },
      replicaNow: fixedNow,
    },
  });
  t.after(async () => {
    await secondary.close().catch(() => undefined);
  });
  await secondary.listen({ host: '127.0.0.1', port: 0 });

  // Wait for secondary WS handshake to complete before pulling the replica.
  await waitUntil(
    async () => {
      const res = await primary.app.inject({ method: 'GET', url: '/trpc/nodes.state' });
      const state = nodesStateSchema.parse(trpcDataEnvelope.parse(res.json()).result.data);
      return state.peers.some((p) => p.nodeId === 'pc' && p.online);
    },
    3000,
    'secondary connected to primary',
  );

  // Pull verified replica on secondary before primary goes offline.
  const pullRes = await secondary.inject({
    method: 'POST',
    url: '/trpc/backup.run',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(pullRes.statusCode, 200);

  // A normal secondary and a normal primary say nothing about the server.
  assert.deepEqual(await inboxItems(secondary), []);
  assert.deepEqual(await inboxItems(primary.app), []);

  // Stop primary -> secondary should write fallback.json and exit with code 75.
  await primary.app.close();
  await waitUntil(() => secondaryExitCodes.length === 1, 4000, 'secondary fallback entry exit');
  assert.equal(secondaryExitCodes[0], RESTART_EXIT_CODE);
  assert.equal(existsSync(fallbackFilePath(secondaryDb)), true);

  await secondary.close();

  // Primary restarts on the configured port while we boot secondary in fallback mode.
  const bootFallback = await prepareServerBoot({ dbPath: secondaryDb, config: secondaryConfig, now: fixedNow });
  assert.ok(bootFallback.fallback);
  assert.equal(bootFallback.config.server.role, 'standalone');
  assert.equal(bootFallback.config.server.primary, undefined);

  const fallbackExitCodes: number[] = [];
  const startStandIn = async () => {
    const app = buildServer({
      dbPath: bootFallback.dbPath,
      config: bootFallback.config,
      fallback: bootFallback.fallback,
      fallbackNotice: bootFallback.fallbackNotice,
      deps: {
        run: createFakeDesktop(),
        buildId: 'test-build',
        fetch: countingFetch(pushes),
        fallbackReturnMs: 40,
        exit: (code) => {
          fallbackExitCodes.push(code);
        },
        replicaNow: fixedNow,
      },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    return { app };
  };
  secondary = (await startStandIn()).app;

  // Entering says it once, on the phone too; a restart in the same episode stays quiet.
  const entered = await inboxItems(secondary);
  assert.deepEqual(
    entered.map(({ title, link, outcome }) => ({ title, link, outcome })),
    [{ title: 'Il server non risponde', link: '/desk/system', outcome: null }],
  );
  await waitUntil(() => pushes.length === 1, 2000, 'outage push');
  await secondary.close();
  secondary = (await startStandIn()).app;
  assert.equal((await inboxItems(secondary)).length, 1);
  assert.equal(pushes.length, 1);

  // Desk state reports fallback active.
  const fallbackStateRes = await secondary.inject({ method: 'GET', url: '/trpc/nodes.state' });
  const fallbackState = nodesStateSchema.parse(trpcDataEnvelope.parse(fallbackStateRes.json()).result.data);
  assert.ok(fallbackState.fallback);

  // Write a change while in fallback.
  const duringFallbackRes = await secondary.inject({
    method: 'POST',
    url: '/trpc/agents.create',
    headers: { 'content-type': 'application/json' },
    payload: { name: 'created-in-fallback' },
  });
  assert.equal(duringFallbackRes.statusCode, 200);

  // Bring primary back on the exact port secondary expects (`bootFallback.fallback.returnToUrl`).
  const returnBoot = await prepareServerBoot({ dbPath: primaryDb, config: primaryConfig, now: fixedNow });
  const returnPrimary = buildServer({
    dbPath: returnBoot.dbPath,
    config: returnBoot.config,
    deps: {
      run: createFakeDesktop(),
      buildId: 'test-build',
      exit: (code) => {
        primaryExitCodes.push(code);
      },
      replicaNow: fixedNow,
    },
  });
  primary = { app: returnPrimary, port: primary.port };
  await returnPrimary.listen({ host: '127.0.0.1', port: primary.port });

  await waitUntil(
    () => primaryExitCodes.includes(RESTART_EXIT_CODE) && fallbackExitCodes.includes(RESTART_EXIT_CODE),
    5000,
    'push-back and primary restore staging exits',
  );
  assert.equal(existsSync(restorePendingDirPath(primaryDb)), true);
  assert.equal(existsSync(fallbackFilePath(secondaryDb)), false);

  await secondary.close();
  await returnPrimary.close();

  // Primary restarts and runs boot swap -> has PC's change AND kept pre-restore live DB in dated backup.
  const postSwapBoot = await prepareServerBoot({ dbPath: primaryDb, config: primaryConfig, now: fixedNow });
  const postSwapPrimary = buildServer({
    dbPath: postSwapBoot.dbPath,
    config: postSwapBoot.config,
    deps: { run: createFakeDesktop(), buildId: 'test-build' },
  });
  primary = { app: postSwapPrimary, port: primary.port };
  await postSwapPrimary.listen({ host: '127.0.0.1', port: 0 });

  const listAfterSwap = await postSwapPrimary.inject({ method: 'GET', url: '/trpc/agents.list' });
  const namesAfterSwap = agentsListSchema
    .parse(trpcDataEnvelope.parse(listAfterSwap.json()).result.data)
    .map((a) => a.name);
  assert.ok(namesAfterSwap.includes('baseline-agent'));
  assert.ok(namesAfterSwap.includes('created-in-fallback'));

  assert.deepEqual(
    (await inboxItems(postSwapPrimary)).map(({ title, outcome }) => ({ title, outcome })),
    [{ title: 'Il server non risponde', outcome: 'Rientrato' }],
  );

  // Old live DB kept in dated backup folder (without the fallback note).
  const preRestoreDb = new DatabaseSync(join(primaryDir, 'backups', '2026-12-08', 'hub.db'), { readOnly: true });
  try {
    const oldNames = preRestoreDb
      .prepare('SELECT name FROM agents')
      .all()
      .map((row) => String(row.name));
    assert.ok(oldNames.includes('baseline-agent'));
    assert.equal(oldNames.includes('created-in-fallback'), false);
  } finally {
    preRestoreDb.close();
  }

  // Secondary normal boot cleans up fallback/ and has no notice.
  const secNormalBoot = await prepareServerBoot({ dbPath: secondaryDb, config: secondaryConfig, now: fixedNow });
  assert.equal(secNormalBoot.fallback, undefined);
  assert.equal(secNormalBoot.fallbackNotice, undefined);
  assert.equal(existsSync(fallbackDirPath(secondaryDb)), false);
});

void test('fallback both-wrote: primary wins, PC copy saved to <date>-fallback, one-time notice dismissed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-fallback-diverge-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const primaryDir = join(root, 'primary');
  const secondaryDir = join(root, 'secondary');
  await mkdir(primaryDir, { recursive: true });
  await mkdir(secondaryDir, { recursive: true });

  const primaryDb = join(primaryDir, 'hub.db');
  const secondaryDb = join(secondaryDir, 'hub.db');
  const tokenPath = join(secondaryDir, 'node.token');
  const fixedNow = () => new Date(Date.UTC(2026, 11, 8, 16, 0, 0));

  const primaryConfig: Config = {
    ...emptyConfig,
    server: { ...emptyConfig.server, role: 'primary', nodeId: 'hub' },
  };
  await pairSecondaryToPrimary(primaryDb, primaryConfig, tokenPath);

  let primary = buildServer({
    dbPath: primaryDb,
    config: primaryConfig,
    deps: { run: createFakeDesktop(), buildId: 'test-build', replicaNow: fixedNow },
  });
  t.after(async () => {
    await primary.close().catch(() => undefined);
  });
  await primary.listen({ host: '127.0.0.1', port: 0 });
  const addr = primary.server.address();
  assert.ok(addr && typeof addr === 'object');
  const primaryPort = addr.port;

  const secondaryConfig: Config = {
    ...emptyConfig,
    server: {
      ...emptyConfig.server,
      role: 'secondary',
      nodeId: 'pc',
      fallbackAfterMs: 1000,
      primary: { url: `http://127.0.0.1:${primaryPort}`, tokenFile: tokenPath, reconnectMs: 1000 },
    },
  };

  const enterExits: number[] = [];
  let boot = await prepareServerBoot({ dbPath: secondaryDb, config: secondaryConfig, now: fixedNow });
  let secondary = buildServer({
    dbPath: boot.dbPath,
    config: boot.config,
    deps: {
      run: createFakeDesktop(),
      buildId: 'test-build',
      exit: (code) => enterExits.push(code),
      replicaNow: fixedNow,
    },
  });
  t.after(async () => {
    await secondary.close().catch(() => undefined);
  });
  await secondary.listen({ host: '127.0.0.1', port: 0 });

  assert.equal(
    (
      await secondary.inject({
        method: 'POST',
        url: '/trpc/backup.run',
        headers: { 'content-type': 'application/json' },
      })
    ).statusCode,
    200,
  );
  await primary.close();

  await waitUntil(() => enterExits.includes(RESTART_EXIT_CODE), 4000, 'fallback entry');
  await secondary.close();

  // Boot secondary in fallback and write a divergent PC note.
  boot = await prepareServerBoot({ dbPath: secondaryDb, config: secondaryConfig, now: fixedNow });
  assert.ok(boot.fallback);
  const returnExits: number[] = [];
  secondary = buildServer({
    dbPath: boot.dbPath,
    config: boot.config,
    fallback: boot.fallback,
    deps: {
      run: createFakeDesktop(),
      buildId: 'test-build',
      fallbackReturnMs: 40,
      exit: (code) => returnExits.push(code),
      replicaNow: fixedNow,
    },
  });
  await secondary.listen({ host: '127.0.0.1', port: 0 });
  assert.equal(
    (
      await secondary.inject({
        method: 'POST',
        url: '/trpc/agents.create',
        headers: { 'content-type': 'application/json' },
        payload: { name: 'pc-divergent-note' },
      })
    ).statusCode,
    200,
  );

  // Meanwhile primary restarts and receives its own concurrent write.
  const primaryExits: number[] = [];
  primary = buildServer({
    dbPath: primaryDb,
    config: primaryConfig,
    deps: {
      run: createFakeDesktop(),
      buildId: 'test-build',
      exit: (code) => primaryExits.push(code),
      replicaNow: fixedNow,
    },
  });
  await primary.listen({ host: '127.0.0.1', port: primaryPort });
  assert.equal(
    (
      await primary.inject({
        method: 'POST',
        url: '/trpc/agents.create',
        headers: { 'content-type': 'application/json' },
        payload: { name: 'primary-concurrent-note' },
      })
    ).statusCode,
    200,
  );

  await waitUntil(() => returnExits.includes(RESTART_EXIT_CODE), 5000, 'both-wrote fallback exit');
  assert.equal(primaryExits.length, 0);
  assert.equal(existsSync(restorePendingDirPath(primaryDb)), false);
  assert.equal(existsSync(fallbackFilePath(secondaryDb)), false);
  assert.equal(existsSync(fallbackNoticeFilePath(secondaryDb)), true);

  await secondary.close();

  // Saved fallback copy contains pc-divergent-note inside <backupRoot>/2026-12-08-fallback/hub.db.
  const savedCopyDb = new DatabaseSync(join(secondaryDir, 'backups', '2026-12-08-fallback', 'hub.db'), {
    readOnly: true,
  });
  try {
    const names = savedCopyDb
      .prepare('SELECT name FROM agents')
      .all()
      .map((row) => String(row.name));
    assert.ok(names.includes('pc-divergent-note'));
  } finally {
    savedCopyDb.close();
  }

  // Primary still has primary-concurrent-note (server wins).
  const primaryAgents = agentsListSchema.parse(
    trpcDataEnvelope.parse((await primary.inject({ method: 'GET', url: '/trpc/agents.list' })).json()).result.data,
  );
  assert.ok(primaryAgents.some((a) => a.name === 'primary-concurrent-note'));
  assert.equal(
    primaryAgents.some((a) => a.name === 'pc-divergent-note'),
    false,
  );

  // Secondary normal boot loads notice, exposes it via nodes.state, and dismiss clears it.
  const postNoticeBoot = await prepareServerBoot({ dbPath: secondaryDb, config: secondaryConfig, now: fixedNow });
  assert.ok(postNoticeBoot.fallbackNotice);
  assert.equal(postNoticeBoot.fallbackNotice.backupDate, '2026-12-08');
  assert.equal(postNoticeBoot.fallbackNotice.backupFolder, '2026-12-08-fallback');
  assert.equal(existsSync(fallbackDirPath(secondaryDb)), false);

  secondary = buildServer({
    dbPath: postNoticeBoot.dbPath,
    config: postNoticeBoot.config,
    fallbackNotice: postNoticeBoot.fallbackNotice,
    deps: { run: createFakeDesktop(), buildId: 'test-build' },
  });
  await secondary.listen({ host: '127.0.0.1', port: 0 });

  const beforeDismiss = nodesStateSchema.parse(
    trpcDataEnvelope.parse((await secondary.inject({ method: 'GET', url: '/trpc/nodes.state' })).json()).result.data,
  );
  assert.equal(beforeDismiss.fallbackNotice?.backupDate, '2026-12-08');

  const dismissRes = await secondary.inject({
    method: 'POST',
    url: '/trpc/nodes.dismissFallbackNotice',
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(dismissRes.statusCode, 200);
  assert.equal(existsSync(fallbackNoticeFilePath(secondaryDb)), false);

  const afterDismiss = nodesStateSchema.parse(
    trpcDataEnvelope.parse((await secondary.inject({ method: 'GET', url: '/trpc/nodes.state' })).json()).result.data,
  );
  assert.equal(afterDismiss.fallbackNotice, undefined);
});

void test('a module closed on the server stays closed on the PC that takes over (plan 264)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-fallback-privacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const primaryDb = join(root, 'primary', 'hub.db');
  const secondaryDb = join(root, 'secondary', 'hub.db');
  const tokenPath = join(root, 'secondary', 'node.token');
  await mkdir(join(root, 'primary'));
  await mkdir(join(root, 'secondary'));
  const primaryConfig: Config = {
    ...emptyConfig,
    server: { ...emptyConfig.server, role: 'primary', nodeId: 'hub' },
    mcp: { ...emptyConfig.mcp, closedModules: ['notes'] },
    privacy: { closedToAssistant: ['calendar'], changedAt: 1000 },
  };
  const token = await pairSecondaryToPrimary(primaryDb, primaryConfig, tokenPath);
  const deps = { run: createFakeDesktop(), buildId: 'test-build', exit: () => {} };
  const primary = buildServer({ dbPath: primaryDb, config: primaryConfig, deps });
  t.after(() => primary.close());
  await primary.listen({ host: '127.0.0.1', port: 0 });
  const addr = primary.server.address();
  assert.ok(addr && typeof addr === 'object');

  // Only the paired PC may read the lists.
  const read = (headers: Record<string, string>) => primary.inject({ url: '/node/backup/privacy', headers });
  assert.equal((await read({})).statusCode, 403);
  assert.equal((await read({ authorization: `Bearer ${token}` })).statusCode, 200);

  // The PC's own list differs from the server's.
  const configPath = join(root, 'secondary', 'config.json');
  const own = { mcp: { closedModules: ['pomodoro'] } };
  await writeFile(configPath, JSON.stringify(own));
  const parsed = configSchema.parse(own);
  const secondaryConfig: Config = {
    ...parsed,
    server: {
      ...parsed.server,
      role: 'secondary',
      nodeId: 'pc',
      fallbackAfterMs: 1000,
      primary: { url: `http://127.0.0.1:${addr.port}`, tokenFile: tokenPath, reconnectMs: 1000 },
    },
  };
  const secondary = buildServer({ dbPath: secondaryDb, config: secondaryConfig, deps });
  t.after(() => secondary.close());
  await secondary.listen({ host: '127.0.0.1', port: 0 });
  const lists = serverPrivacyPath(secondaryDb);
  await waitUntil(
    async () => {
      await secondary.inject({ method: 'POST', url: '/trpc/backup.run', payload: {} });
      return (await readServerPrivacy(lists)) !== undefined;
    },
    4000,
    'the closed modules on the PC',
  );
  await primary.close();
  await waitUntil(() => existsSync(fallbackFilePath(secondaryDb)), 4000, 'fallback marker');
  await secondary.close();

  const boot = await prepareServerBoot({ dbPath: secondaryDb, config: secondaryConfig });
  assert.ok(boot.fallback);
  assert.deepEqual(boot.config.mcp.closedModules, ['pomodoro', 'notes']);
  assert.deepEqual(boot.config.privacy, { closedToAssistant: ['calendar'], changedAt: 1000 });

  const standIn = buildServer({
    dbPath: boot.dbPath,
    config: boot.config,
    fallback: boot.fallback,
    settings: { configPath },
    deps,
  });
  t.after(() => standIn.close());
  const post = (path: string, payload: object) => standIn.inject({ method: 'POST', url: `/trpc/${path}`, payload });
  const page = async () => {
    const res = await standIn.inject({ url: '/trpc/settings.privacy' });
    return z
      .object({ closedToAgents: z.array(z.string()), closedToAssistant: z.array(z.string()) })
      .parse(trpcDataEnvelope.parse(res.json()).result.data);
  };
  assert.deepEqual(await page(), { closedToAgents: ['pomodoro', 'notes'], closedToAssistant: ['calendar'] });

  // An IA save applies without a restart: it must not reopen anything.
  assert.equal((await post('settings.save', { module: 'ia', value: {} })).statusCode, 200);
  assert.deepEqual(boot.config.mcp.closedModules, ['pomodoro', 'notes']);

  // The owner's own save on the PC wins while it stands in: what they reopen is open.
  const saved = await post('settings.savePrivacy', { closedToAgents: ['notes'], closedToAssistant: [], fields: [] });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(await page(), { closedToAgents: ['notes'], closedToAssistant: [] });
  const again = await prepareServerBoot({
    dbPath: secondaryDb,
    config: configSchema.parse({
      ...secondaryConfig,
      ...z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(configPath, 'utf8'))),
      server: secondaryConfig.server,
    }),
  });
  assert.deepEqual(again.config.mcp.closedModules, ['notes']);
  assert.deepEqual(again.config.privacy.closedToAssistant, []);
  assert.ok((again.config.privacy.changedAt ?? 0) > 1000);
});

void test('an older server without the list leaves the last known one in place', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-server-privacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'server-privacy.json');
  assert.equal(await readServerPrivacy(path), undefined);
  await writeServerPrivacy(path, { closedToAgents: ['notes'], closedToAssistant: [] });
  const secondary = createReplicaSecondary({
    backupRoot: join(root, 'backups'),
    primaryUrl: 'https://hub.example.test',
    tokenPath: join(root, 'node-token'),
    readToken: async () => ({ ok: true, token: 'fake' }),
    fetch: async () => new Response('Not found', { status: 404 }),
    onPrivacy: (privacy) => writeServerPrivacy(path, privacy),
  });
  await secondary.pull();
  assert.deepEqual((await readServerPrivacy(path))?.closedToAgents, ['notes']);
});

const moduleApi = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);

/** An invented discovered module with one owner table and one service table it declares as such. */
async function writeMemoModule(root: string, name = 'memo') {
  const migration = join(root, name, 'drizzle', '20261105000000_init');
  await mkdir(migration, { recursive: true });
  await writeFile(
    join(migration, 'migration.sql'),
    'CREATE TABLE `memo` (`id` text PRIMARY KEY);\n--> statement-breakpoint\nCREATE TABLE `cache` (`id` text PRIMARY KEY, `v` text NOT NULL);',
  );
  await writeFile(
    join(root, name, 'server.ts'),
    `import { defineModule } from ${moduleApi('./module.ts')}; import { router } from ${moduleApi('./trpc.ts')};
export default defineModule({
  name: ${JSON.stringify(name)},
  migrations: ${JSON.stringify(join(root, name, 'drizzle'))},
  mergeRules: { cache: { serverWins: true } },
  create: () => ({ router: router({}) }),
});`,
  );
}

function sql(path: string, statement: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout = 5000; ${statement}`);
  } finally {
    db.close();
  }
}

function column(path: string, query: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare(query)
      .all()
      .map((row) => Object.values(row)[0]);
  } finally {
    db.close();
  }
}

void test('both wrote different things: the PC writes come back onto the server', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-fallback-merge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const primaryDir = join(root, 'primary');
  const secondaryDir = join(root, 'secondary');
  const moduleRoot = join(root, 'module-root');
  await mkdir(primaryDir);
  await mkdir(secondaryDir);
  await writeMemoModule(moduleRoot);
  await writeMemoModule(moduleRoot, 'tags');
  const primaryDb = join(primaryDir, 'hub.db');
  const secondaryDb = join(secondaryDir, 'hub.db');
  const tokenPath = join(secondaryDir, 'node.token');
  const fixedNow = () => new Date(Date.UTC(2026, 11, 8, 12));
  const primaryConfig: Config = {
    ...emptyConfig,
    server: { ...emptyConfig.server, role: 'primary', nodeId: 'hub' },
  };
  await pairSecondaryToPrimary(primaryDb, primaryConfig, tokenPath);

  const apps: ReturnType<typeof buildServer>[] = [];
  t.after(async () => {
    for (const app of apps) await app.close().catch(() => undefined);
  });
  async function start(
    dbPath: string,
    config: Config,
    exits: number[],
    { port = 0, fetchFn }: { port?: number; fetchFn?: typeof fetch } = {},
  ) {
    const boot = await prepareServerBoot({ dbPath, config, now: fixedNow });
    const app = buildServer({
      dbPath: boot.dbPath,
      config: boot.config,
      fallback: boot.fallback,
      fallbackNotice: boot.fallbackNotice,
      moduleRoots: [moduleRoot],
      deps: {
        run: createFakeDesktop(),
        buildId: 'test-build',
        fallbackReturnMs: 40,
        exit: (code) => void exits.push(code),
        replicaNow: fixedNow,
        ...(fetchFn && { fetch: fetchFn }),
      },
    });
    apps.push(app);
    await app.listen({ host: '127.0.0.1', port });
    const address = app.server.address();
    assert.ok(address && typeof address === 'object');
    return { app, boot, port: address.port };
  }

  const memoDb = (dir: string) => join(dir, 'modules', 'memo.db');
  const primary = await start(primaryDb, primaryConfig, []);
  sql(memoDb(primaryDir), `INSERT INTO cache VALUES ('k', 'base')`);
  sql(
    primaryDb,
    `INSERT INTO job_schedules (id, action, kind, every_minutes, enabled) VALUES ('s1', 'invented.run', 'every', 60, 0)`,
  );

  const secondaryConfig: Config = {
    ...emptyConfig,
    server: {
      ...emptyConfig.server,
      role: 'secondary',
      nodeId: 'pc',
      fallbackAfterMs: 1000,
      primary: { url: `http://127.0.0.1:${primary.port}`, tokenFile: tokenPath, reconnectMs: 1000 },
    },
  };
  const enterExits: number[] = [];
  const secondary = await start(secondaryDb, secondaryConfig, enterExits);
  const pulled = await secondary.app.inject({ method: 'POST', url: '/trpc/backup.run', payload: {} });
  assert.equal(pulled.statusCode, 200);
  await primary.app.close();
  await waitUntil(() => enterExits.includes(RESTART_EXIT_CODE), 5000, 'fallback entry');
  await secondary.app.close();

  // The server is asked to restore only after it wrote once more: the first push is refused.
  let restores = 0;
  const statuses: number[] = [];
  const lateWrite: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith('/node/backup/restore')) return fetch(input, init);
    if (restores++ === 0) sql(primaryDb, noteSql('late-server'));
    const res = await fetch(input, init);
    statuses.push(res.status);
    return res;
  };
  const noteSql = (id: string) =>
    `INSERT INTO notes (id, text, for_day, source, created_at, updated_at) VALUES ('${id}', '${id}', '2026-12-08', 'desk', 1, 1)`;
  const returnExits: number[] = [];
  const standIn = await start(secondaryDb, secondaryConfig, returnExits, { fetchFn: lateWrite });
  const fallback = standIn.boot.fallback;
  assert.ok(fallback);
  const fallbackDir = dirname(standIn.boot.dbPath);
  sql(standIn.boot.dbPath, `${noteSql('from-pc')}; UPDATE job_schedules SET last_run_at = 2`);
  sql(memoDb(fallbackDir), `UPDATE cache SET v = 'pc'; INSERT INTO memo VALUES ('from-pc')`);
  const tagsDb = (dir: string) => join(dir, 'modules', 'tags.db');
  sql(tagsDb(fallbackDir), `INSERT INTO memo VALUES ('tag-from-pc')`);
  const replica = join(secondaryDir, 'backups', 'replicas', 'primary', fallback.replicaFolder);
  assert.equal(existsSync(join(replica, 'hub.db')), true);

  // The server's own writes while the PC could not see it: service data and an Inbox row on the id the PC took.
  sql(
    primaryDb,
    `${noteSql('from-server')}; UPDATE job_schedules SET last_run_at = 3;
     INSERT INTO agent_results (writer, created_at, title, summary) VALUES ('system', 1, 'Invented server item', '')`,
  );
  sql(memoDb(primaryDir), `UPDATE cache SET v = 'server'`);
  sql(tagsDb(primaryDir), `INSERT INTO memo VALUES ('tag-from-server')`);

  const primaryExits: number[] = [];
  const returned = await start(primaryDb, primaryConfig, primaryExits, { port: primary.port });
  await waitUntil(
    () => primaryExits.includes(RESTART_EXIT_CODE) && returnExits.includes(RESTART_EXIT_CODE),
    10_000,
    'the merged push',
  );
  assert.deepEqual(statuses, [409, 200]);
  assert.equal(existsSync(fallbackFilePath(secondaryDb)), false);
  assert.equal(existsSync(fallbackNoticeFilePath(secondaryDb)), false);
  assert.equal(existsSync(replica), true);
  const parked = join(secondaryDir, 'backups', '2026-12-08-fallback', 'hub.db');
  assert.deepEqual(column(parked, 'SELECT id FROM notes'), ['from-pc']);
  await standIn.app.close();
  await returned.app.close();

  const swapped = await start(primaryDb, primaryConfig, []);
  assert.deepEqual(column(primaryDb, 'SELECT id FROM notes ORDER BY id'), ['from-pc', 'from-server', 'late-server']);
  assert.deepEqual(column(primaryDb, 'SELECT last_run_at FROM job_schedules'), [3]);
  assert.deepEqual(column(memoDb(primaryDir), 'SELECT id FROM memo'), ['from-pc']);
  assert.deepEqual(column(memoDb(primaryDir), 'SELECT v FROM cache'), ['server']);
  assert.deepEqual(column(tagsDb(primaryDir), 'SELECT id FROM memo ORDER BY id'), ['tag-from-pc', 'tag-from-server']);
  assert.deepEqual(
    (await inboxItems(swapped.app))
      .map(({ title, outcome }) => [title, outcome])
      .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
    [
      ['Il server non risponde', 'Rientrato'],
      ['Invented server item', null],
    ],
  );
});
