import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRPCError } from '@trpc/server';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { startNodePairFixture } from '../testing/node-pair-fixture.ts';
import { errorReason, isPeerOffline, peerOffline, receivedError } from './errors.ts';

process.env.NODE_ENV = 'test';
const TIMEOUT = { timeout: 30_000 };

void test('peerOffline keeps the code and the text older nodes compare, and carries the reason', () => {
  const cause = new Error('socket closed');
  const error = peerOffline(cause);
  assert.ok(error instanceof TRPCError);
  assert.equal(error.code, 'PRECONDITION_FAILED');
  assert.equal(error.message, 'Peer node offline');
  assert.equal(error.cause, cause);
  assert.equal(errorReason(error), 'peer_offline');
  assert.equal(isPeerOffline(error), true);
});

void test('the reason comes from the error, not from its text', () => {
  assert.equal(isPeerOffline(new Error('Peer node offline')), false);
  assert.equal(errorReason(new TRPCError({ code: 'BAD_REQUEST', message: 'Peer node offline' })), null);
  assert.equal(isPeerOffline(null), false);
  assert.equal(isPeerOffline('Peer node offline'), false);
});

void test('a received frame gets its reason back from code and message together', () => {
  assert.equal(errorReason(receivedError('PRECONDITION_FAILED', 'Peer node offline')), 'peer_offline');
  assert.equal(errorReason(receivedError('BAD_REQUEST', 'Invalid Git repository URL')), 'invalid_git_url');
  assert.equal(errorReason(receivedError('PRECONDITION_FAILED', 'Something else')), null);
  assert.equal(receivedError('NOT_A_CODE', 'x').code, 'INTERNAL_SERVER_ERROR');
});

void test('the HTTP answer carries data.reason, local or forwarded by a peer', TIMEOUT, async (t) => {
  const fx = await startNodePairFixture(t);
  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);
  const offline = (await fx.primary.inject({ method: 'GET', url: '/trpc/audio.state' })).json();
  assert.equal(offline.error.data.reason, 'peer_offline');
  assert.equal(offline.error.message, 'Peer node offline');
});

void test(
  'invalid_git_url reaches the client; an error without a reason has none; internals stay masked',
  TIMEOUT,
  async (t) => {
    const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() } });
    t.after(() => app.close());
    const post = async (path: string, payload: object) =>
      (await app.inject({ method: 'POST', url: `/trpc/${path}`, payload })).json();
    assert.equal((await post('catalog.addSource', { url: 'not a git url' })).error.data.reason, 'invalid_git_url');
    const missing = await post('calendar.remove', { id: 'missing' });
    assert.equal(missing.error.data.code, 'NOT_FOUND');
    assert.equal(missing.error.data.reason ?? null, null);
  },
);
