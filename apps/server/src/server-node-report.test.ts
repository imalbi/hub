import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { emptyConfig } from './core/config.ts';
import { defineModule } from './core/module.ts';
import { protectedProcedure, router } from './core/trpc.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

const playedEntrySchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
  title: z.string().min(1).max(500),
  artist: z.string().max(500),
  cover: z.string().max(2048).nullable(),
  playedAt: z.number().int().nonnegative(),
});

type PlayedEntry = z.infer<typeof playedEntrySchema>;

function createReportTestModule() {
  return defineModule({
    name: 'reporttest',
    runsOn: 'any',
    create: (deps) => {
      const history: PlayedEntry[] = [];
      const favorites: Array<{ id: string; title: string; artist: string }> = [];
      return {
        router: router({
          recordPlayed: protectedProcedure
            .meta({
              label: 'Registra ascolto',
              description: 'Record a played track in history',
              nodeReport: true,
              pageOnly: true,
            })
            .input(playedEntrySchema)
            .mutation(({ input }) => {
              history.push(input);
            }),
          toggleFavorite: protectedProcedure
            .meta({ label: 'Preferito', description: 'Toggle a favorite track' })
            .input(
              z.object({
                id: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
                title: z.string().min(1).max(500),
                artist: z.string().max(500),
              }),
            )
            .mutation(({ input }) => {
              favorites.push(input);
            }),
          sendReport: protectedProcedure
            .input(z.object({ action: z.string().min(1), payload: z.unknown().optional() }))
            .mutation(({ input }) => ({
              hasHook: deps.reportToPrimary !== undefined,
              sent: deps.reportToPrimary ? deps.reportToPrimary(input.action, input.payload) : false,
            })),
          hasHook: protectedProcedure.query(() => ({ hasHook: deps.reportToPrimary !== undefined })),
          history: protectedProcedure.query(() => history),
          favorites: protectedProcedure.query(() => favorites),
        }),
      };
    },
  });
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 1500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await sleep(15);
  }
  throw new Error('Timed out waiting for condition');
}

void test('186: secondary sends report for nodeReport action to primary only, rejects non-nodeReport and malformed input without dropping connection', async (t) => {
  const fx = await startNodePairFixture(t, {
    testModules: [createReportTestModule()],
    captureFrames: true,
  });

  // Primary does not receive reportToPrimary; secondary does.
  const primaryHook = await fx.primaryCall('GET', 'reporttest.hasHook');
  assert.equal(primaryHook.ok, true);
  assert.deepEqual(primaryHook.data, { hasHook: false });

  const secondaryHook = await fx.secondaryCall('GET', 'reporttest.hasHook');
  assert.equal(secondaryHook.ok, true);
  assert.deepEqual(secondaryHook.data, { hasHook: true });

  // Hidden from registry.list on primary via pageOnly: true.
  const registryRes = await fx.primaryCall('GET', 'registry.list');
  assert.equal(registryRes.ok, true);
  const paths = z
    .array(z.object({ path: z.string() }))
    .parse(registryRes.data)
    .map((item) => item.path);
  assert.equal(paths.includes('reporttest.recordPlayed'), false);
  assert.equal(paths.includes('reporttest.toggleFavorite'), true);

  // 1. Valid report lands in primary history and not secondary history.
  const validTrack: PlayedEntry = {
    id: 'abcdefghijk',
    title: 'First Track',
    artist: 'First Artist',
    cover: 'https://i.ytimg.com/cover.jpg',
    playedAt: 1_700_000_000_000,
  };
  const sendOk = await fx.secondaryCall('POST', 'reporttest.sendReport', {
    action: 'reporttest.recordPlayed',
    payload: validTrack,
  });
  assert.equal(sendOk.ok, true);
  assert.deepEqual(sendOk.data, { hasHook: true, sent: true });

  const primaryHistory = await waitFor(async () => {
    const res = await fx.primaryCall('GET', 'reporttest.history');
    if (!res.ok) return undefined;
    const rows = z.array(playedEntrySchema).parse(res.data);
    return rows.length > 0 ? rows : undefined;
  });
  assert.deepEqual(primaryHistory, [validTrack]);

  const secondaryHistory = await fx.secondaryCall('GET', 'reporttest.history');
  assert.equal(secondaryHistory.ok, true);
  assert.deepEqual(secondaryHistory.data, []);

  // 2. Action without meta.nodeReport is dropped; primary favorites remain empty.
  const sendForbidden = await fx.secondaryCall('POST', 'reporttest.sendReport', {
    action: 'reporttest.toggleFavorite',
    payload: { id: 'abcdefghijk', title: 'Blocked', artist: 'Artist' },
  });
  assert.equal(sendForbidden.ok, true);
  assert.deepEqual(sendForbidden.data, { hasHook: true, sent: true });

  // 3. Malformed zod input for nodeReport action is rejected without closing the connection.
  const sendMalformed = await fx.secondaryCall('POST', 'reporttest.sendReport', {
    action: 'reporttest.recordPlayed',
    payload: { id: 'bad', title: 'Broken', artist: 'Artist', cover: null, playedAt: -1 },
  });
  assert.equal(sendMalformed.ok, true);
  assert.deepEqual(sendMalformed.data, { hasHook: true, sent: true });

  // 4. Subsequent valid report still arrives on primary, proving the connection stayed open.
  const secondTrack: PlayedEntry = {
    id: '00000000001',
    title: 'Second Track',
    artist: 'Second Artist',
    cover: null,
    playedAt: 1_700_000_030_000,
  };
  const sendSecond = await fx.secondaryCall('POST', 'reporttest.sendReport', {
    action: 'reporttest.recordPlayed',
    payload: secondTrack,
  });
  assert.equal(sendSecond.ok, true);
  assert.deepEqual(sendSecond.data, { hasHook: true, sent: true });

  const bothRows = await waitFor(async () => {
    const res = await fx.primaryCall('GET', 'reporttest.history');
    if (!res.ok) return undefined;
    const rows = z.array(playedEntrySchema).parse(res.data);
    return rows.length >= 2 ? rows : undefined;
  });
  assert.deepEqual(bothRows, [validTrack, secondTrack]);

  const primaryFavorites = await fx.primaryCall('GET', 'reporttest.favorites');
  assert.equal(primaryFavorites.ok, true);
  assert.deepEqual(primaryFavorites.data, []);

  assert.ok(
    fx.capturedFrames.some(
      (entry) =>
        entry.direction === 'secondary->primary' &&
        typeof entry.frame === 'object' &&
        entry.frame !== null &&
        't' in entry.frame &&
        entry.frame.t === 'report',
    ),
  );

  // 5. When primary goes offline, secondary's reportToPrimary returns false.
  await fx.stopPrimary();
  const disconnectedResult = await waitFor(async () => {
    const res = await fx.secondaryCall('POST', 'reporttest.sendReport', {
      action: 'reporttest.recordPlayed',
      payload: validTrack,
    });
    if (!res.ok) return undefined;
    const parsed = z.object({ hasHook: z.boolean(), sent: z.boolean() }).parse(res.data);
    return !parsed.sent ? parsed : undefined;
  });
  assert.deepEqual(disconnectedResult, { hasHook: true, sent: false });
});

void test('186: standalone server does not expose reportToPrimary to modules', async (t) => {
  const standalone = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), testModules: [createReportTestModule()] },
    config: emptyConfig,
  });
  t.after(() => standalone.close());

  const res = await standalone.inject({ method: 'GET', url: '/trpc/reporttest.hasHook' });
  assert.equal(res.statusCode, 200);
  const parsed = z.object({ result: z.object({ data: z.object({ hasHook: z.boolean() }) }) }).parse(res.json());
  assert.equal(parsed.result.data.hasHook, false);
});
