import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudLimiterError } from '../../core/cloud-limiter.ts';
import { withTimeout } from './service.ts';

void test('withTimeout rejects at once with the abort reason when the external signal is already aborted', async () => {
  const reason = new Error('user cancelled');
  const external = AbortSignal.abort(reason);
  let called = false;
  await assert.rejects(
    withTimeout(1000, external, async () => {
      called = true;
      return 1;
    }),
    (error) => error === reason,
  );
  assert.equal(called, false);
});

void test('withTimeout passes the external abort reason to the run signal', async () => {
  const reason = new Error('stop');
  const external = new AbortController();
  let seen: unknown;
  const result = withTimeout(1000, external.signal, (signal) => {
    return new Promise<string>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        seen = signal.reason;
        reject(new Error('aborted'));
      });
    });
  });
  external.abort(reason);
  await assert.rejects(result, /aborted/);
  assert.equal(seen, reason);
});

void test('withTimeout throws CloudLimiterError timeout when the timer fires first', async () => {
  await assert.rejects(
    withTimeout(10, undefined, (signal) => {
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }),
    (error) => error instanceof CloudLimiterError && error.kind === 'timeout',
  );
});

void test('withTimeout returns the result and ignores a later external abort', async () => {
  const external = new AbortController();
  const value = await withTimeout(1000, external.signal, async () => 'ok');
  assert.equal(value, 'ok');
  external.abort();
});

void test('withTimeout rethrows a plain run error unchanged', async () => {
  const boom = new Error('boom');
  await assert.rejects(
    withTimeout(1000, undefined, async () => {
      throw boom;
    }),
    (error) => error === boom,
  );
});

void test('withTimeout turns a synchronous throw in run into a rejection', async () => {
  const boom = new Error('sync');
  await assert.rejects(
    withTimeout(1000, undefined, () => {
      throw boom;
    }),
    (error) => error === boom,
  );
});
