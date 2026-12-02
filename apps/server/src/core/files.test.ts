import assert from 'node:assert/strict';
import { access, mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { mock, test } from 'node:test';
import { TRPCError } from '@trpc/server';
import { createFiles } from './files.ts';

void test('opaque file ids expire after an hour and shutdown removes remaining files', async (t) => {
  const files = createFiles();
  t.after(() => files.close());
  const first = await files.put(Buffer.from('first'), { name: 'example.txt', mime: 'text/plain' });
  const stored = await files.get(first.fileId);
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => mock.timers.reset());
  mock.timers.tick(60 * 60 * 1000);
  await assert.rejects(files.get(first.fileId), /expired/);
  await assert.rejects(access(stored.path));
  await assert.rejects(files.get('../../other-file'), /not found/);
  const second = await files.put(Buffer.from('second'), { name: 'example.txt', mime: 'text/plain' });
  const path = (await files.get(second.fileId)).path;
  await files.close();
  await assert.rejects(access(path));
});

void test('entry quota rejects a 51st upload and recovers after expiry', async (t) => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  const files = createFiles();
  t.after(() => files.close());
  for (let i = 0; i < 50; i++) {
    await files.put(Buffer.from(`f${i}`), { name: `f${i}.txt`, mime: 'text/plain' });
  }
  await assert.rejects(
    files.put(Buffer.from('overflow'), { name: 'overflow.txt', mime: 'text/plain' }),
    (error: unknown) => error instanceof TRPCError && error.code === 'PAYLOAD_TOO_LARGE',
  );
  mock.timers.tick(60 * 60 * 1000);
  const afterExpiry = await files.put(Buffer.from('ok'), { name: 'ok.txt', mime: 'text/plain' });
  assert.equal(afterExpiry.name, 'ok.txt');
});

void test('byte quota rejects uploads exceeding the total cap', async (t) => {
  const files = createFiles({ maxTotalBytes: 10 });
  t.after(() => files.close());
  await files.put(Buffer.from('123456'), { name: 'a.txt', mime: 'text/plain' });
  await assert.rejects(
    files.put(Buffer.from('12345'), { name: 'b.txt', mime: 'text/plain' }),
    (error: unknown) => error instanceof TRPCError && error.code === 'PAYLOAD_TOO_LARGE',
  );
  const fits = await files.put(Buffer.from('1234'), { name: 'c.txt', mime: 'text/plain' });
  assert.equal(fits.name, 'c.txt');
});

void test('concurrent uploads cannot exceed entry or byte quotas', async (t) => {
  for (const limits of [
    { maxEntries: 2, maxTotalBytes: 100 },
    { maxEntries: 100, maxTotalBytes: 8 },
  ]) {
    const files = createFiles(limits);
    t.after(() => files.close());
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => files.put(Buffer.from('1234'), { name: 'file.txt', mime: 'text/plain' })),
    );
    const succeeded = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    assert.equal(succeeded.length, 2);
    assert.equal(rejected.length, 3);
    for (const result of rejected) {
      assert.ok(result.reason instanceof TRPCError && result.reason.code === 'PAYLOAD_TOO_LARGE');
    }
    for (const result of succeeded) assert.equal((await files.read(result.value.fileId)).length, 4);
  }
});

void test('failed writes release their entry and byte reservations', async (t) => {
  const files = createFiles({ maxEntries: 1, maxTotalBytes: 4 });
  t.after(() => files.close());
  const initial = await files.put(Buffer.from('1234'), { name: 'file.txt', mime: 'text/plain' });
  const root = dirname((await files.get(initial.fileId)).path);
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => mock.timers.reset());
  mock.timers.tick(60 * 60 * 1000);
  await rm(root, { recursive: true, force: true });
  await assert.rejects(files.put(Buffer.from('1234'), { name: 'file.txt', mime: 'text/plain' }));
  await mkdir(root);
  const stored = await files.put(Buffer.from('1234'), { name: 'file.txt', mime: 'text/plain' });
  assert.equal((await files.read(stored.fileId)).length, 4);
});
