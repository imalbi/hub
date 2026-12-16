import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRPCError } from '@trpc/server';
import { openDb } from '../db/index.ts';
import { createLlmUsageStore } from '../db/llm-usage.ts';
import { createLlmGate } from './llm-gate.ts';

void test('the daily cap blocks calls and resets on the next local day', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 1, 12) });
  const gate = createLlmGate();
  let calls = 0;
  const call = () => Promise.resolve(++calls);
  assert.equal(await gate(2, call), 1);
  assert.equal(await gate(2, call), 2);
  await assert.rejects(gate(2, call), { reason: 'cap' });
  assert.equal(calls, 2);
  t.mock.timers.setTime(new Date(2026, 0, 2, 12).getTime());
  assert.equal(await gate(2, call), 3);
});

void test('calls wait in FIFO order and start at least the configured interval apart', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const gate = createLlmGate();
  let finish: (() => void) | undefined;
  const starts: number[] = [];
  const first = gate(
    3,
    () => {
      starts.push(Date.now());
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
    { minIntervalMs: 4_000 },
  );
  const second = gate(
    3,
    () => {
      starts.push(Date.now());
      return Promise.resolve();
    },
    { minIntervalMs: 4_000 },
  );
  assert.deepEqual(starts, [100_000]);
  assert.equal(gate.used(), 1);
  finish?.();
  await first;
  await Promise.resolve();
  t.mock.timers.tick(3_999);
  await Promise.resolve();
  assert.deepEqual(starts, [100_000]);
  t.mock.timers.tick(1);
  await second;
  assert.deepEqual(starts, [100_000, 104_000]);
  assert.equal(gate.used(), 2);
});

void test('the timeout aborts the provider and rejects', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = createLlmGate();
  let signal: AbortSignal | undefined;
  const result = gate(1, (s) => {
    signal = s;
    return new Promise<void>(() => {});
  });
  t.mock.timers.tick(30_000);
  await assert.rejects(result, { reason: 'timeout' });
  assert.equal(signal?.aborted, true);
});

void test('a timed-out call stays in flight until its provider settles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = createLlmGate();
  let finish: (() => void) | undefined;
  const first = gate(
    3,
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  t.mock.timers.tick(30_000);
  await assert.rejects(first, { reason: 'timeout' });
  let started = false;
  const second = gate(3, () => {
    started = true;
    return Promise.resolve();
  });
  assert.equal(started, false);
  finish?.();
  await second;
  assert.equal(started, true);
});

void test('an uncounted call queues behind the others but neither meets the cap nor uses it', async () => {
  const gate = createLlmGate();
  const call = () => Promise.resolve('ok');
  assert.equal(await gate(1, call), 'ok');
  await assert.rejects(gate(1, call), { reason: 'cap' });
  assert.equal(await gate(1, call, { counted: false }), 'ok');
  assert.equal(gate.used(), 1);
});

void test('a front call runs ahead of waiting calls without interrupting the active call', async () => {
  const gate = createLlmGate();
  const order: string[] = [];
  let finish: (() => void) | undefined;
  const first = gate(10, () => {
    order.push('active');
    return new Promise<void>((resolve) => {
      finish = resolve;
    });
  });
  const waiting = ['one', 'two'].map((name) =>
    gate(10, async () => {
      order.push(name);
    }),
  );
  const front = gate(
    10,
    async () => {
      order.push('front');
    },
    { front: true },
  );
  finish?.();
  await Promise.all([first, ...waiting, front]);
  assert.deepEqual(order, ['active', 'front', 'one', 'two']);
});

void test('SQLite usage survives a fresh gate and follows the local calendar day', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 1, 23, 59) });
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const store = createLlmUsageStore(db);
  const first = createLlmGate(store);
  await first(2, async () => 'one');
  const restarted = createLlmGate(store);
  assert.equal(restarted.used(), 1);
  await restarted(2, async () => 'two');
  await assert.rejects(
    first(2, async () => 'blocked'),
    { reason: 'cap' },
  );
  t.mock.timers.setTime(new Date(2026, 0, 2, 0, 1).getTime());
  assert.equal(restarted.used(), 0);
  await restarted(2, async () => 'new day');
  assert.equal(store.read('2026-01-01'), 2);
  assert.equal(store.read('2026-01-02'), 1);
});

void test('a usage store failure rejects without calling the provider or blocking the queue', async () => {
  let attempts = 0;
  const gate = createLlmGate({
    read: () => 0,
    increment: () => {
      throw new Error('storage unavailable');
    },
  });
  await assert.rejects(
    gate(1, async () => {
      attempts++;
    }),
    /storage unavailable/,
  );
  assert.equal(await gate(0, async () => 'recovered', { counted: false }), 'recovered');
  assert.equal(attempts, 0);
});

void test('custom timeoutMs overrides the default 30s timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = createLlmGate();
  let signal: AbortSignal | undefined;
  const result = gate(
    1,
    (s) => {
      signal = s;
      return new Promise<void>(() => {});
    },
    { counted: false, timeoutMs: 120_000 },
  );
  t.mock.timers.tick(30_000);
  assert.equal(signal?.aborted, false);
  t.mock.timers.tick(90_000);
  await assert.rejects(result, { reason: 'timeout' });
  assert.equal(signal?.aborted, true);
});

void test('a call refused because the LLM peer is offline gives its daily slot back', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 1, 12) });
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const store = createLlmUsageStore(db);
  for (const gate of [createLlmGate(store), createLlmGate()]) {
    await assert.rejects(
      gate(1, () => Promise.reject(new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Peer node offline' }))),
      { message: 'Peer node offline' },
    );
    assert.equal(gate.used(), 0);
    await assert.rejects(
      gate(1, () => Promise.reject(new Error('model crashed'))),
      /model crashed/,
    );
    assert.equal(gate.used(), 1);
  }
});

void test('rolling window allows calls under cap, rejects crossing cap immediately, and allows again after windowMs', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const gate = createLlmGate(undefined, { windowMs: 60_000 });
  let calls = 0;
  let releaseFirst: (() => void) | undefined;

  const first = gate(1, () => {
    calls += 1;
    return new Promise<string>((resolve) => {
      releaseFirst = () => resolve('first');
    });
  });

  // Crossing the cap while an earlier call is still in flight rejects immediately without queuing.
  await assert.rejects(
    gate(1, () => {
      calls += 1;
      return Promise.resolve('blocked');
    }),
    { reason: 'cap' },
  );
  assert.equal(calls, 1);
  assert.equal(gate.used(), 1);

  releaseFirst?.();
  assert.equal(await first, 'first');

  assert.equal(
    await gate(2, () => {
      calls += 1;
      return Promise.resolve('second');
    }),
    'second',
  );
  assert.equal(calls, 2);
  assert.equal(gate.used(), 2);

  await assert.rejects(
    gate(2, () => {
      calls += 1;
      return Promise.resolve('still-blocked');
    }),
    { reason: 'cap' },
  );
  assert.equal(calls, 2);

  t.mock.timers.tick(59_999);
  await assert.rejects(
    gate(2, () => {
      calls += 1;
      return Promise.resolve('still-inside-window');
    }),
    { reason: 'cap' },
  );
  assert.equal(calls, 2);

  t.mock.timers.tick(1);
  assert.equal(gate.used(), 0);
  assert.equal(
    await gate(2, () => {
      calls += 1;
      return Promise.resolve('after-window');
    }),
    'after-window',
  );
  assert.equal(calls, 3);
});
