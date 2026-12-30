import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOutputBuffer, type JobOutputLine } from './job-output.ts';

function line(id: number, message = `Riga ${id + 1}`): JobOutputLine {
  return { id, at: 1000 + id * 100, stream: 'stdout', message };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

void test('re-reads on reconnect, fills missed lines in order without duplicates, and merges live arrivals', async () => {
  const pushed: JobOutputLine[] = [];
  const buffer = createOutputBuffer((batch) => pushed.push(...batch));

  const first = deferred<JobOutputLine[]>();
  buffer.startRead(() => first.promise);
  buffer.receive(line(2));
  first.resolve([line(0), line(1), line(2)]);
  await Promise.resolve();
  await Promise.resolve();

  buffer.receive(line(3));
  // Socket drops: lines 4 and 5 are missed, then reconnect triggers a second read while line 6 arrives live.
  const second = deferred<JobOutputLine[]>();
  buffer.startRead(() => second.promise);
  buffer.receive(line(6));
  second.resolve([line(0), line(1), line(2), line(3), line(4), line(5), line(6)]);
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(
    pushed.map((item) => item.id),
    [0, 1, 2, 3, 4, 5, 6],
  );
});

void test('a failed read still flushes buffered and subsequent live lines', async () => {
  const pushed: JobOutputLine[] = [];
  const buffer = createOutputBuffer((batch) => pushed.push(...batch));

  const read = deferred<JobOutputLine[]>();
  buffer.startRead(() => read.promise);
  buffer.receive(line(1));
  read.reject(new Error('offline'));
  await Promise.resolve();
  await Promise.resolve();

  buffer.receive(line(2));
  assert.deepEqual(
    pushed.map((item) => item.id),
    [1, 2],
  );
});

void test('ignores a stale read that resolves after a newer reconnect read started', async () => {
  const pushed: JobOutputLine[] = [];
  const buffer = createOutputBuffer((batch) => pushed.push(...batch));

  const stale = deferred<JobOutputLine[]>();
  const fresh = deferred<JobOutputLine[]>();
  buffer.startRead(() => stale.promise);
  buffer.startRead(() => fresh.promise);
  buffer.receive(line(3));

  stale.resolve([line(0)]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pushed.length, 0);

  fresh.resolve([line(0), line(1), line(2)]);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(
    pushed.map((item) => item.id),
    [0, 1, 2, 3],
  );
});

void test('preserves the server [truncated] prefix verbatim', async () => {
  const pushed: JobOutputLine[] = [];
  const buffer = createOutputBuffer((batch) => pushed.push(...batch));

  buffer.startRead(() => Promise.resolve([line(5, '[truncated] Riga 6'), line(6)]));
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(pushed, [line(5, '[truncated] Riga 6'), line(6)]);
});
