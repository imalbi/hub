import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildServer } from '../server.ts';
import type { createConfirmations } from '../core/confirmations.ts';
import { createFakeDesktop } from './fake-desktop.ts';
import { createFakeStorage } from './fake-storage.ts';

void test('a new fake process isolates abandoned storage and pending confirmations without cleaning the old run', async (t) => {
  const runDir = mkdtempSync(join(tmpdir(), 'hub-fake-storage-test-'));
  t.after(() => rmSync(runDir, { recursive: true, force: true }));
  const firstStorage = createFakeStorage(runDir);
  let first: ReturnType<typeof createConfirmations> | undefined;
  const abandoned = buildServer({
    dbPath: join(firstStorage, 'hub-e2e.db'),
    deps: {
      run: createFakeDesktop(),
      onConfirmations: (value) => {
        first = value;
      },
    },
  });
  t.after(() => abandoned.close());
  await abandoned.ready();
  const added = await abandoned.inject({
    method: 'POST',
    url: '/trpc/notes.add',
    payload: { text: 'Abandoned fixture' },
  });
  assert.equal(added.statusCode, 200);
  assert.ok(first);
  first.subscribe(() => undefined);
  const pending = first.request({
    agentId: 1,
    name: 'Fixture agent',
    action: 'system.powerOff',
    input: {},
    run: async () => undefined,
  });
  assert.ok(pending);
  writeFileSync(join(firstStorage, 'config.json'), '{"fixture":true}');

  // No close or cleanup: the previous process may have crashed with SQLite/WAL and module files still present.
  const nextStorage = createFakeStorage(runDir);
  let next: ReturnType<typeof createConfirmations> | undefined;
  const fresh = buildServer({
    dbPath: join(nextStorage, 'hub-e2e.db'),
    deps: {
      run: createFakeDesktop(),
      onConfirmations: (value) => {
        next = value;
      },
    },
  });
  t.after(() => fresh.close());
  await fresh.ready();
  assert.equal(readFileSync(join(runDir, 'hub-e2e-storage'), 'utf8'), nextStorage);
  assert.deepEqual((await fresh.inject('/trpc/notes.open')).json().result.data, []);
  assert.ok(next);
  assert.deepEqual(next.status(pending, 1), { state: 'expired' });
  const notices: unknown[] = [];
  next.subscribe((items) => notices.push(items));
  assert.deepEqual(notices, [[]]);
  assert.deepEqual(first.status(pending, 1), { state: 'pending' });
  assert.equal(readFileSync(join(firstStorage, 'config.json'), 'utf8'), '{"fixture":true}');

  // The restart operation reuses the process's chosen path, retaining settings and paired/module data.
  await fresh.inject({ method: 'POST', url: '/trpc/notes.add', payload: { text: 'Retained on restart' } });
  await fresh.close();
  const restarted = buildServer({ dbPath: join(nextStorage, 'hub-e2e.db'), deps: { run: createFakeDesktop() } });
  t.after(() => restarted.close());
  await restarted.ready();
  assert.equal((await restarted.inject('/trpc/notes.open')).json().result.data[0].text, 'Retained on restart');
});
