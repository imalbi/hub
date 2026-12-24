import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLlmGate } from './llm-gate.ts';

/** A call that stays in flight until `finish`, and writes its name in `order` when it starts. */
function heldCall(order: string[], name: string) {
  let finish = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    call: () => {
      order.push(name);
      return done;
    },
    finish,
  };
}

void test('the timeout aborts the provider and rejects, 30 s unless the call says otherwise', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = createLlmGate(2);
  const signals: AbortSignal[] = [];
  const never = (signal: AbortSignal) => {
    signals.push(signal);
    return new Promise<void>(() => {});
  };
  const usual = gate(never);
  const long = gate(never, { timeoutMs: 120_000 });
  t.mock.timers.tick(30_000);
  await assert.rejects(usual, { reason: 'timeout' });
  assert.deepEqual(
    signals.map((signal) => signal.aborted),
    [true, false],
  );
  t.mock.timers.tick(90_000);
  await assert.rejects(long, { reason: 'timeout' });
  assert.equal(signals[1]?.aborted, true);
});

void test('a timed-out call keeps its lane until its provider settles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = createLlmGate();
  const order: string[] = [];
  const held = heldCall(order, 'first');
  const first = gate(held.call);
  t.mock.timers.tick(30_000);
  await assert.rejects(first, { reason: 'timeout' });
  const second = gate(async () => {
    order.push('second');
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['first']);
  held.finish();
  await second;
  assert.deepEqual(order, ['first', 'second']);
});

void test('front calls run before the waiting ones, in the order they came, without interrupting the active call', async () => {
  const gate = createLlmGate();
  const order: string[] = [];
  const active = heldCall(order, 'active');
  const calls = [gate(active.call)];
  for (const [name, front] of [
    ['one', false],
    ['two', false],
    ['front one', true],
    ['front two', true],
  ] as const) {
    calls.push(
      gate(
        async () => {
          order.push(name);
        },
        { front },
      ),
    );
  }
  assert.deepEqual(order, ['active']);
  active.finish();
  await Promise.all(calls);
  assert.deepEqual(order, ['active', 'front one', 'front two', 'one', 'two']);
});

void test('a raised concurrency starts waiting calls at once, a lowered one lets the running calls end', async () => {
  const gate = createLlmGate();
  const order: string[] = [];
  const [first, second, third] = ['first', 'second', 'third'].map((name) => heldCall(order, name));
  assert.ok(first && second && third);
  const calls = [first, second, third].map((held) => gate(held.call));
  assert.deepEqual(order, ['first']);

  gate.setConcurrency(2);
  assert.deepEqual(order, ['first', 'second']);

  gate.setConcurrency(1);
  first.finish();
  await calls[0];
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['first', 'second']);
  second.finish();
  await calls[1];
  third.finish();
  await calls[2];
  assert.deepEqual(order, ['first', 'second', 'third']);
});

void test('a failing or throwing call rejects with its own error and frees its lane', async () => {
  const gate = createLlmGate();
  const rejected = gate(() => Promise.reject(new Error('boom')));
  const thrown = gate(() => {
    throw new Error('sync boom');
  });
  const recovered = gate(() => Promise.resolve('ok'));
  await assert.rejects(rejected, /boom/);
  await assert.rejects(thrown, /sync boom/);
  assert.equal(await recovered, 'ok');
});
