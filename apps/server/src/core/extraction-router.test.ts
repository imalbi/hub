import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { createFakeExtraction } from '../testing/fake-extraction.ts';
import { configSchema } from './config.ts';
import { createExtractionRouter } from './extraction-router.ts';
import { createExtractionAdapter } from './extraction-adapter.ts';
import { createCapabilityRegistry, type NewMailEvent } from './capabilities.ts';
import { createExtraction, startAutoMailExtraction } from './extraction.ts';
import { testLlm } from '../testing/llm.ts';
import { createConfirmations } from './confirmations.ts';
import type { Context } from './trpc.ts';
import { openDb } from '../db/index.ts';
import { createFiles } from './files.ts';
import { createJobRunner } from './jobs.ts';
import { streamSpawn } from './exec.ts';
import { createDeviceSockets } from './auth.ts';
import { router } from './trpc.ts';
import type { createConfirmations as ConfirmationsFactory } from './confirmations.ts';

void test('mounted extraction executes individual notes/calendar actions and denies anonymous access before capability reads', async (t) => {
  let reads = 0;
  let confirmations: ReturnType<typeof ConfirmationsFactory> | undefined;
  const fixture = createFakeExtraction();
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    isLoopback: (peer) => peer.headers['x-fixture-owner'] === 'yes',
    deps: {
      run: createFakeDesktop(),
      onConfirmations: (value) => {
        confirmations = value;
      },
      fetch: async (url, init) => {
        const address = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        return fixture.fetch(address, init) ?? Response.error();
      },
      configureCapabilities: (caps) =>
        caps.register('mail', {
          ...fixture.mail,
          listThreadEntries: (...args) => {
            reads++;
            return fixture.mail.listThreadEntries(...args);
          },
        }),
    },
  });
  t.after(() => app.close());
  await app.ready();
  // Pairing and agent registration are exercised through their real administration routes by the auth suites.
  const headers = { 'x-fixture-owner': 'yes' };
  const registry = await app.inject({ url: '/trpc/registry.list', headers });
  assert.equal(registry.statusCode, 200);
  const actions = z
    .object({ result: z.object({ data: z.array(z.object({ path: z.string() })) }) })
    .parse(registry.json()).result.data;
  assert.equal(
    actions.some((action) => action.path.startsWith('extraction.')),
    false,
  );
  const source = { kind: 'mail', source: 'mail-messages', id: 'fixture:1' };
  const read = await app.inject({
    url: `/trpc/extraction.source?input=${encodeURIComponent(JSON.stringify(source))}`,
    headers,
  });
  assert.equal(read.statusCode, 200);
  const body = JSON.stringify({ kind: 'mail', query: 'Fixture' });
  const selected = await app.inject({
    method: 'POST',
    url: '/trpc/extraction.sources',
    headers: { ...headers, 'content-type': 'application/json' },
    payload: body,
  });
  assert.equal(selected.statusCode, 200);
  assert.equal(
    z.object({ result: z.object({ data: z.array(z.object({ id: z.string() })) }) }).parse(selected.json()).result
      .data[0]?.id,
    'fixture:1',
  );
  const before = reads;
  for (const [path, input, method] of [
    ['source', source, 'GET'],
    ['sources', { kind: 'mail', query: 'Fixture' }, 'POST'],
    ['preview', source, 'POST'],
    ['reviews', { ids: [] }, 'GET'],
    ['edit', { id: 'a'.repeat(64), input: {} }, 'POST'],
    ['reject', { id: 'a'.repeat(64) }, 'POST'],
    ['request', { id: 'a'.repeat(64) }, 'POST'],
  ] as const) {
    const response = await app.inject(
      method === 'GET'
        ? { url: `/trpc/extraction.${path}?input=${encodeURIComponent(JSON.stringify(input))}` }
        : { method, url: `/trpc/extraction.${path}`, payload: input },
    );
    assert.equal(response.statusCode, 401, path);
  }
  assert.equal(reads, before);
  assert.ok(confirmations);
  const pending: string[] = [];
  const unsubscribe = confirmations.subscribe((items) => {
    pending.splice(0, pending.length, ...items.map((item) => item.id));
  });
  t.after(unsubscribe);
  const preview = await app.inject({ method: 'POST', url: '/trpc/extraction.preview', headers, payload: source });
  assert.equal(preview.statusCode, 200, preview.body);
  const reviews = z
    .object({
      result: z.object({ data: z.object({ reviews: z.array(z.object({ id: z.string(), kind: z.string() })) }) }),
    })
    .parse(preview.json()).result.data.reviews;
  assert.equal(reviews.length, 2);
  for (const review of reviews) {
    const requested = await app.inject({
      method: 'POST',
      url: '/trpc/extraction.request',
      headers,
      payload: { id: review.id },
    });
    assert.equal(requested.statusCode, 200, requested.body);
    assert.equal(pending.length, 1);
    const confirmation = pending[0];
    assert.ok(confirmation);
    await confirmations.confirm(confirmation, { kind: 'loopback' });
  }
  const notes = await app.inject({ url: '/trpc/notes.open', headers });
  assert.deepEqual(
    z
      .object({
        result: z.object({
          data: z.array(z.object({ text: z.string(), about: z.object({ source: z.string(), id: z.string() }) })),
        }),
      })
      .parse(notes.json()).result.data,
    [{ text: 'Porta documenti', about: { source: 'mail-messages', id: 'fixture:1' } }],
  );
  const events = await app.inject({
    url: `/trpc/calendar.range?input=${encodeURIComponent(JSON.stringify({ from: '2026-12-02', to: '2026-12-02' }))}`,
    headers,
  });
  assert.equal(
    z.object({ result: z.object({ data: z.array(z.object({ title: z.string() })) }) }).parse(events.json()).result
      .data[0]?.title,
    'Colloquio fixture',
  );
});

void test('all extraction router procedures reject device, agent and loopback agentRequest before adapters', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 1);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  // These fixtures are persisted only in an in-memory database.
  const caps = createCapabilityRegistry();
  caps.register('mail', {
    ...createFakeExtraction().mail,
    accounts: () => {
      throw new Error('Unauthorized capability read');
    },
  });
  const adapter = createExtractionAdapter(caps);
  const service = createExtraction(
    () => router({}),
    createConfirmations(),
    adapter,
    { numCtx: 8192 },
    undefined,
    testLlm(
      async () => {
        throw new Error('No model access');
      },
      {
        config: { ...configSchema.parse({}).assistant, model: 'fixture', numCtx: 8192 },
      },
    ),
  );
  const routes = createExtractionRouter(service, caps, adapter);
  const ctx: Context = {
    db,
    files,
    jobs,
    config: configSchema.parse({ assistant: { enabled: true } }),
    run: createFakeDesktop(),
    client: { kind: 'loopback' },
    sockets: createDeviceSockets(),
    remoteAddress: '',
    restart: () => false,
  };
  const clients = [
    { kind: 'device', deviceId: 1, expiresAt: Date.now() + 10000, scope: 'deck' },
    { kind: 'agent', agentId: 1, name: 'Fixture' },
    { kind: 'anonymous' },
    { kind: 'loopback' },
  ] as const;
  for (const client of clients) {
    const caller = routes.createCaller({ ...ctx, client, agentRequest: client.kind === 'loopback' });
    for (const call of [
      () => caller.source({ kind: 'mail', source: 'mail-messages', id: 'fixture:1' }),
      () => caller.sources({ kind: 'mail', query: 'Fixture' }),
      () => caller.preview({ kind: 'mail', source: 'mail-messages', id: 'fixture:1' }),
      () => caller.pending(),
      () => caller.reviews({ ids: [] }),
      () => caller.edit({ id: 'a'.repeat(64), input: {} }),
      () => caller.reject({ id: 'a'.repeat(64) }),
      () => caller.request({ id: 'a'.repeat(64) }),
    ])
      await assert.rejects(
        call,
        (error: unknown) =>
          error instanceof Error && 'code' in error && (error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED'),
      );
  }
});

void test('extraction.pending lists ready reviews and startAutoMailExtraction previews new mail once', async (t) => {
  const fixture = createFakeExtraction();
  let previews = 0;
  let listener: ((event: NewMailEvent) => void) | undefined;
  let unsubscribed = false;
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 1);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  const caps = createCapabilityRegistry();
  caps.register('mail', {
    ...fixture.mail,
    onNewMail(fn) {
      listener = fn;
      return () => {
        unsubscribed = true;
      };
    },
  });
  const adapter = createExtractionAdapter(caps);
  const service = createExtraction(
    () => router({}),
    createConfirmations(),
    adapter,
    { numCtx: 8192 },
    undefined,
    testLlm(
      async (url, init) => {
        const address = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        return fixture.fetch(address, init) ?? Response.error();
      },
      {
        config: { ...configSchema.parse({}).assistant, model: 'fixture', numCtx: 8192 },
      },
    ),
  );
  const routes = createExtractionRouter(service, caps, adapter);
  const ctx: Context = {
    db,
    files,
    jobs,
    config: configSchema.parse({ assistant: { enabled: true } }),
    run: createFakeDesktop(),
    client: { kind: 'loopback' },
    sockets: createDeviceSockets(),
    remoteAddress: '',
    restart: () => false,
  };
  const ownerCaller = routes.createCaller(ctx);
  assert.deepEqual(await ownerCaller.pending(), []);

  let shouldFail = false;
  const mailCap = caps.get('mail');
  assert.ok(mailCap);
  const stop = startAutoMailExtraction(
    mailCap,
    async (_previewCtx, selection, mode) => {
      assert.equal(mode.automatic, true);
      previews++;
      if (shouldFail) throw new Error('preview failed');
      return service.preview(ctx, selection, mode);
    },
    db,
  );
  assert.ok(listener);
  listener({ account: 'fixture', messageIds: ['1', '1'] });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(previews, 1);

  assert.deepEqual(await ownerCaller.pending(), []);
  await service.preview(ctx, { kind: 'mail', source: 'mail-messages', id: 'fixture:1' });
  const pending = await ownerCaller.pending();
  assert.ok(pending.length >= 1);
  assert.equal(pending[0]?.state, 'ready');

  shouldFail = true;
  listener({ account: 'fixture', messageIds: ['2'] });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(previews, 2);

  stop();
  assert.equal(unsubscribed, true);
  listener({ account: 'fixture', messageIds: ['3'] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(previews, 2);
});
