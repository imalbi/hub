import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { emptyConfig } from './core/config.ts';
import { localDay } from './core/day.ts';
import { defineModule } from './core/module.ts';
import { localModelsUrl, localUrl } from './core/llm-http.ts';
import { protectedProcedure, router } from './core/trpc.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';
import { TEST_NOW } from './testing/test-clock.ts';

const briefResultSchema = z.object({
  status: z.string(),
  bullets: z.array(z.string()),
});

const fetchProbeModule = defineModule({
  name: 'llmprobe',
  runsOn: 'primary',
  create: ({ fetch: modFetch }) => ({
    router: router({
      callUrl: protectedProcedure.input(z.object({ url: z.string() })).mutation(async ({ input }) => {
        const res = await modFetch(input.url, { method: 'POST', body: '{"probe":true}' });
        return { status: res.status, body: await res.text() };
      }),
    }),
  }),
});

void test('A3: brief.refresh and module fetch on primary route LLM calls to secondary and keep non-LLM URLs local', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: TEST_NOW });
  const primarySeenUrls: string[] = [];
  const secondarySeenUrls: string[] = [];

  const fx = await startNodePairFixture(t, {
    testModules: [fetchProbeModule],
    primaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 2048,
      parallel: 1,
      cloud: { mode: 'fallback', active: '', profiles: [] },
    },
    primaryFetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      primarySeenUrls.push(url);
      if (url === 'https://external.example.test/data') {
        return new Response('local-ok', { status: 200 });
      }
      return Response.json({ choices: [{ message: { content: '{"bullets":["Local"]}' } }] });
    },
    secondaryFetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      secondarySeenUrls.push(url);
      if (url === localModelsUrl) {
        return Response.json({ data: [{ id: 'test-model' }] });
      }
      if (url === localUrl) {
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ bullets: ['Mattina libera'] }) } }],
          usage: { prompt_tokens: 10 },
        });
      }
      return new Response('', { status: 404 });
    },
  });

  // Secondary probed localModelsUrl and advertised local-llm.
  assert.equal(secondarySeenUrls.includes(localModelsUrl), true);

  // Seed one note for today so brief.refresh calls the LLM on secondary instead of taking the empty-day shortcut.
  const noteRes = await fx.primaryCall('POST', 'notes.add', { text: 'Controllo', forDay: localDay(TEST_NOW) });
  assert.equal(noteRes.ok, true);

  // brief.refresh on primary is answered by the fake engine on secondary.
  const briefRes = await fx.primaryCall('POST', 'calendar.brief.refresh');
  assert.equal(briefRes.ok, true);
  const brief = briefResultSchema.parse(briefRes.data);
  assert.equal(brief.status, 'ready');
  assert.deepEqual(brief.bullets, ['Mattina libera']);
  assert.equal(primarySeenUrls.includes(localUrl), false);
  assert.equal(secondarySeenUrls.includes(localUrl), true);

  // Non-LLM URL through ModuleDeps.fetch stays local on primary.
  const externalRes = await fx.primaryCall('POST', 'llmprobe.callUrl', { url: 'https://external.example.test/data' });
  assert.equal(externalRes.ok, true);
  assert.deepEqual(externalRes.data, { status: 200, body: 'local-ok' });
  assert.equal(primarySeenUrls.includes('https://external.example.test/data'), true);
  assert.equal(secondarySeenUrls.includes('https://external.example.test/data'), false);

  // Assistant on primary routes through /node/ws to secondaryFetch (never baseFetch).
  const secondaryCountBeforeWarm = secondarySeenUrls.length;
  const warmRes = await fx.primaryCall('POST', 'assistant.warm');
  assert.equal(warmRes.ok, true);
  for (let i = 0; i < 40 && secondarySeenUrls.length === secondaryCountBeforeWarm; i += 1) {
    await sleep(10);
  }
  assert.equal(primarySeenUrls.includes(localModelsUrl), false);
  assert.ok(secondarySeenUrls.length > secondaryCountBeforeWarm);
  assert.equal(secondarySeenUrls.at(-1), localModelsUrl);

  // When secondary goes offline, primary ModuleDeps.fetch for an LLM URL throws Peer node offline.
  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);

  const offlineRes = await fx.primaryCall('POST', 'llmprobe.callUrl', { url: localUrl });
  assert.equal(offlineRes.ok, false);
  if (!offlineRes.ok) {
    assert.equal(offlineRes.code, 'PRECONDITION_FAILED');
    assert.equal(offlineRes.message, 'Peer node offline');
  }
});

void test('A2: standalone keeps baseFetch unwrapped for local engine URLs', async (t) => {
  const seenUrls: string[] = [];
  const app = buildServer({
    dbPath: ':memory:',
    deps: {
      run: createFakeDesktop(),
      testModules: [fetchProbeModule],
      fetch: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        seenUrls.push(url);
        return new Response('standalone-ok', { status: 200 });
      },
    },
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'standalone' } },
  });
  t.after(() => app.close());

  const res = await app.inject({
    method: 'POST',
    url: '/trpc/llmprobe.callUrl',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ url: localUrl }),
  });
  assert.equal(res.statusCode, 200);
  const parsed = z
    .object({ result: z.object({ data: z.object({ status: z.number(), body: z.string() }) }) })
    .parse(res.json());
  assert.deepEqual(parsed.result.data, { status: 200, body: 'standalone-ok' });
  assert.deepEqual(seenUrls, [localUrl]);
});

void test('D1: primary without peer lists fixture mail while brief.refresh and extraction.preview return Peer node offline', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: TEST_NOW });
  const today = TEST_NOW.toISOString();
  const fakeMailModule = defineModule({
    name: 'fakemail',
    runsOn: 'primary',
    provides: ['mail'],
    create: ({ capabilities }) => {
      const entries = [
        {
          mailbox: 'inbox' as const,
          folder: 'INBOX',
          id: '310',
          messageId: 'offer@example.org',
          inReplyTo: [],
          subject: 'Offerta di colloquio',
          date: today,
          counterpart: 'recruiter@example.org',
        },
      ];
      capabilities.register('mail', {
        onNewMail: () => () => {},
        accounts: () => [{ account: 'work', label: 'Lavoro' }],
        listThreadEntries: async () => ({ entries, truncated: false }),
        readMessageText: async (_account, _mailbox, id) =>
          id === '310' ? 'Buongiorno, colloquio 2026-12-08 alle 10:00.' : null,
        threadOf: (_list, messageId) => ({
          messageId,
          key: messageId,
          waiting: false,
          messages: entries,
        }),
      });
      return {
        router: router({
          list: protectedProcedure.query(() => entries.map((e) => ({ id: e.id, subject: e.subject }))),
        }),
      };
    },
  });

  const fx = await startNodePairFixture(t, {
    testModules: [fakeMailModule],
    primaryAssistant: {
      enabled: true,
      model: 'test-model',
      numCtx: 2048,
      parallel: 1,
      cloud: { mode: 'fallback', active: '', profiles: [] },
    },
  });

  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);

  const listRes = await fx.primaryCall('GET', 'fakemail.list');
  assert.equal(listRes.ok, true);
  assert.deepEqual(listRes.data, [{ id: '310', subject: 'Offerta di colloquio' }]);

  const noteRes = await fx.primaryCall('POST', 'notes.add', { text: 'Controllo', forDay: localDay(TEST_NOW) });
  assert.equal(noteRes.ok, true);

  const briefOffline = await fx.primaryCall('POST', 'calendar.brief.refresh');
  assert.equal(briefOffline.ok, false);
  if (!briefOffline.ok) {
    assert.equal(briefOffline.code, 'PRECONDITION_FAILED');
    assert.equal(briefOffline.message, 'Peer node offline');
  }

  const extractionOffline = await fx.primaryCall('POST', 'extraction.preview', {
    kind: 'mail',
    source: 'mail-messages',
    id: 'work:310',
  });
  assert.equal(extractionOffline.ok, false);
  if (!extractionOffline.ok) {
    assert.equal(extractionOffline.code, 'PRECONDITION_FAILED');
    assert.equal(extractionOffline.message, 'Peer node offline');
  }
});
