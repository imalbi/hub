import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { TRPCError } from '@trpc/server';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { callAgentAction } from './agent-action.ts';
import { createConfirmations } from './confirmations.ts';
import { createConfirmationsRouter } from './confirmations-router.ts';
import { openDb } from '../db/index.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { createDeviceSockets } from './auth.ts';
import { emptyConfig } from './config.ts';
import { streamSpawn } from './exec.ts';
import { createFiles } from './files.ts';
import { createJobRunner } from './jobs.ts';
import { loopbackProcedure, protectedProcedure, publicProcedure, router, type Context } from './trpc.ts';

void test('an agent cannot confirm a dangerous action even with confirmed true', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  let called = false;
  const app = router({
    danger: protectedProcedure
      .meta({ label: 'Danger', description: 'A dangerous action', danger: true })
      .input(z.object({ confirmed: z.literal(true) }))
      .mutation(() => {
        called = true;
      }),
  });
  const caller = app.createCaller({
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: emptyConfig,
    client: { kind: 'agent', agentId: 1, name: 'Test' },
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  });
  await assert.rejects(caller.danger({ confirmed: true }));
  assert.equal(called, false);
});

void test('a device cannot approve loopback actions; the PC can still approve the pending request', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  const confirmations = createConfirmations();
  const unsubscribe = confirmations.subscribe(() => {});
  t.after(unsubscribe);
  let calls = 0;
  const app = router({
    danger: loopbackProcedure
      .meta({ label: 'Test', description: 'PC only', danger: true })
      .input(z.object({ confirmed: z.literal(true) }))
      .mutation(() => ++calls),
    allowed: protectedProcedure
      .meta({ label: 'Test', description: 'Paired devices allowed', danger: true })
      .input(z.object({ confirmed: z.literal(true) }))
      .mutation(() => ++calls),
    broken: protectedProcedure
      .meta({ label: 'Test', description: 'Always fails', danger: true })
      .input(z.object({ confirmed: z.literal(true) }))
      .mutation(() => {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Not configured' });
      }),
    confirmations: createConfirmationsRouter(confirmations),
  });
  const context: Context = {
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: emptyConfig,
    client: { kind: 'loopback' },
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  };
  const agent = { kind: 'agent', agentId: 0, name: 'Local agent' } satisfies Context['client'];
  const requested = await callAgentAction(app, confirmations, context, agent, 'danger');
  const { id } = z.object({ id: z.string() }).parse(requested.result);
  const phone = app.createCaller({
    ...context,
    client: { kind: 'device', deviceId: 1, expiresAt: Date.now() + 86_400_000, scope: 'deck' },
  });
  await assert.rejects(phone.confirmations.confirm({ id, confirmed: true }), { code: 'FORBIDDEN' });
  assert.equal(calls, 0);
  assert.deepEqual(confirmations.status(id, 0), { state: 'pending' });
  await app.createCaller(context).confirmations.confirm({ id, confirmed: true });
  assert.equal(calls, 1);
  const allowed = await callAgentAction(app, confirmations, context, agent, 'allowed');
  await phone.confirmations.confirm({ id: z.object({ id: z.string() }).parse(allowed.result).id, confirmed: true });
  assert.equal(calls, 2);
  // Regression: a confirmed action that failed was answered as done.
  const broken = await callAgentAction(app, confirmations, context, agent, 'broken');
  const brokenId = z.object({ id: z.string() }).parse(broken.result).id;
  await assert.rejects(phone.confirmations.confirm({ id: brokenId, confirmed: true }), {
    code: 'PRECONDITION_FAILED',
    message: 'Not configured',
  });
  assert.equal(confirmations.status(brokenId, 0).state, 'failed');
  // Over HTTP too: an error never answers 200.
  const again = await callAgentAction(app, confirmations, context, agent, 'broken');
  const response = await fetchRequestHandler({
    endpoint: '/trpc',
    router: app,
    req: new Request('http://hub.test/trpc/confirmations.confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: z.object({ id: z.string() }).parse(again.result).id, confirmed: true }),
    }),
    createContext: () => context,
  });
  assert.equal(response.status, 412);
  const expired = app.createCaller({
    ...context,
    client: { kind: 'device', deviceId: 1, expiresAt: Date.now(), scope: 'deck' },
  });
  await assert.rejects(expired.allowed({ confirmed: true }), { code: 'UNAUTHORIZED' });
  assert.equal(calls, 2);
});

void test('an answer that hides a failure never leaves as 200; a query may still report one elsewhere', async (t) => {
  const env = process.env.NODE_ENV;
  t.after(() => {
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
  });
  process.env.NODE_ENV = 'test';
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  const app = router({
    refused: publicProcedure.query(() => ({ ok: false })),
    broken: publicProcedure.mutation(() => ({ status: 'failed', error: 'x' })),
    voice: publicProcedure.query(() => ({ phase: 'error', error: 'audio' })),
    fine: publicProcedure.mutation(() => ({ ok: true, error: null })),
  });
  const context: Context = {
    db,
    files,
    jobs,
    run: createFakeDesktop(),
    config: emptyConfig,
    client: { kind: 'loopback' },
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  };
  const status = async (path: string, method: 'GET' | 'POST') => {
    const init =
      method === 'POST' ? { method, headers: { 'content-type': 'application/json' }, body: '{}' } : { method };
    const req = new Request(`http://hub.test/trpc/${path}`, init);
    return (await fetchRequestHandler({ endpoint: '/trpc', router: app, req, createContext: () => context })).status;
  };
  assert.equal(await status('refused', 'GET'), 500);
  assert.equal(await status('broken', 'POST'), 500);
  assert.equal(await status('voice', 'GET'), 200);
  assert.equal(await status('fine', 'POST'), 200);

  // On the real Hub a doubtful answer is only logged; `ok: false` is still refused.
  process.env.NODE_ENV = 'production';
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(await status('broken', 'POST'), 200);
  assert.deepEqual(warn.mock.calls[0]?.arguments, ['broken failed without throwing']);
  assert.equal(await status('refused', 'GET'), 500);
});
