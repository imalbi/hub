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

void test('concurrency = 2 overlaps two calls and queues the third; concurrency = 1 stays serial', async () => {
  const serial = createLlmGate(undefined, { concurrency: 1 });
  let serialInFlight = 0;
  let serialMax = 0;
  let releaseSerialFirst: (() => void) | undefined;
  const s1 = serial(5, () => {
    serialInFlight++;
    serialMax = Math.max(serialMax, serialInFlight);
    return new Promise<void>((resolve) => {
      releaseSerialFirst = () => {
        serialInFlight--;
        resolve();
      };
    });
  });
  const s2 = serial(5, async () => {
    serialInFlight++;
    serialMax = Math.max(serialMax, serialInFlight);
    serialInFlight--;
  });
  assert.equal(serialMax, 1);
  releaseSerialFirst?.();
  await Promise.all([s1, s2]);
  assert.equal(serialMax, 1);

  const parallel = createLlmGate(undefined, { concurrency: 2 });
  let inFlight = 0;
  let maxInFlight = 0;
  const releases: Array<() => void> = [];
  const startWork = (label: string) =>
    parallel(5, () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<string>((resolve) => {
        releases.push(() => {
          inFlight--;
          resolve(label);
        });
      });
    });
  const p1 = startWork('first');
  const p2 = startWork('second');
  const p3 = startWork('third');
  assert.equal(inFlight, 2);
  assert.equal(maxInFlight, 2);
  assert.equal(releases.length, 2);
  releases[0]?.();
  assert.equal(await p1, 'first');
  await Promise.resolve();
  assert.equal(releases.length, 3);
  releases[1]?.();
  releases[2]?.();
  assert.deepEqual(await Promise.all([p2, p3]), ['second', 'third']);
  assert.equal(maxInFlight, 2);
});

void test('dynamic concurrency applies to the next start and drains queued work when raised', async () => {
  let limit = 1;
  const gate = createLlmGate(undefined, { concurrency: () => limit });
  let inFlight = 0;
  const releases: Array<() => void> = [];
  const makeCall = () =>
    gate(5, () => {
      inFlight++;
      return new Promise<void>((resolve) => {
        releases.push(() => {
          inFlight--;
          resolve();
        });
      });
    });
  const first = makeCall();
  const second = makeCall();
  const third = makeCall();
  assert.equal(inFlight, 1);

  limit = 2;
  gate.setConcurrency?.(() => limit);
  assert.equal(inFlight, 2);
  assert.equal(releases.length, 2);

  limit = 1;
  releases[0]?.();
  await first;
  await Promise.resolve();
  // One lane is still held by `second`, so with limit = 1 `third` waits until `second` finishes.
  assert.equal(inFlight, 1);
  assert.equal(releases.length, 2);

  releases[1]?.();
  await second;
  await Promise.resolve();
  assert.equal(releases.length, 3);
  releases[2]?.();
  await third;
});

void test('front, per-call timeout and daily cap behave per call under concurrency = 2', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 0, 1, 12).getTime() });
  const gate = createLlmGate(undefined, { concurrency: 2 });
  const order: string[] = [];
  let releaseFirst: (() => void) | undefined;
  let releaseSecond: (() => void) | undefined;

  const first = gate(
    3,
    () => {
      order.push('first');
      return new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    },
    { timeoutMs: 1_000 },
  );
  const second = gate(
    3,
    () => {
      order.push('second');
      return new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
    },
    { timeoutMs: 5_000 },
  );
  const queued = gate(3, async () => {
    order.push('queued');
  });
  const front = gate(
    3,
    async () => {
      order.push('front');
    },
    { front: true },
  );

  t.mock.timers.tick(1_000);
  await assert.rejects(first, { reason: 'timeout' });
  // Timed-out first still holds its lane until its provider promise settles, and second did not time out yet.
  assert.deepEqual(order, ['first', 'second']);
  releaseFirst?.();
  await Promise.resolve();
  await front;
  // Cap is 3 and first, second, front already used 3 slots, so queued fails with cap.
  await assert.rejects(queued, { reason: 'cap' });
  releaseSecond?.();
  await second;
  assert.deepEqual(order, ['first', 'second', 'front']);
});

void test('a failing or throwing call frees its lane under concurrency = 2', async () => {
  const gate = createLlmGate(undefined, { concurrency: 2 });
  let releaseHold: (() => void) | undefined;
  const hold = gate(
    5,
    () =>
      new Promise<void>((resolve) => {
        releaseHold = resolve;
      }),
  );
  const rejected = gate(5, () => Promise.reject(new Error('boom')));
  const syncThrow = gate(5, () => {
    throw new Error('sync boom');
  });
  const recovered = gate(5, () => Promise.resolve('ok'));

  await assert.rejects(rejected, /boom/);
  await assert.rejects(syncThrow, /sync boom/);
  assert.equal(await recovered, 'ok');
  releaseHold?.();
  await hold;
});

void test('minIntervalMs pacing prevents two calls from starting inside the interval even with concurrency > 1', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
  const gate = createLlmGate(undefined, { concurrency: 2 });
  const starts: number[] = [];
  let releaseFirst: (() => void) | undefined;
  const first = gate(
    5,
    () => {
      starts.push(Date.now());
      return new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    },
    { minIntervalMs: 4_000 },
  );
  const second = gate(
    5,
    () => {
      starts.push(Date.now());
      return Promise.resolve();
    },
    { minIntervalMs: 4_000 },
  );
  assert.deepEqual(starts, [100_000]);
  t.mock.timers.tick(3_999);
  await Promise.resolve();
  assert.deepEqual(starts, [100_000]);
  t.mock.timers.tick(1);
  await second;
  assert.deepEqual(starts, [100_000, 104_000]);
  releaseFirst?.();
  await first;
});
