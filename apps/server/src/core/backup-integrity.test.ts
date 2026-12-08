import assert from 'node:assert/strict';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { openDatabase, openDb } from '../db/index.ts';
import { createBackup } from './backup.ts';

const date = '2026-11-27';
const failure = { status: 'failed', error: 'Copia non riuscita' };
type Options = Parameters<typeof createBackup>[0];

async function fixture(t: TestContext, options: Partial<Options> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'hub-backup-integrity-'));
  const core = new DatabaseSync(':memory:');
  core.exec("create table probe (value text); insert into probe values ('before')");
  const dir = join(root, 'backups');
  const init = { dbPath: join(root, 'hub.db'), core, dir, now: () => new Date(2026, 10, 27), ...options };
  const service = createBackup(init);
  const handles = [core];
  t.after(async () => {
    await service.close();
    for (const handle of handles) handle.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, core, handles, dir, service, init, path: join(dir, date) };
}

function values(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare('select value from probe')
      .all()
      .map((row) => row.value);
  } finally {
    db.close();
  }
}

void test('an empty dated directory is failed and cannot suppress the daily copy', async (t) => {
  const { path, service } = await fixture(t);
  await mkdir(path, { recursive: true });
  assert.deepEqual(await service.state(), failure);
  await service.ensureToday();
  assert.equal((await service.state()).status, 'ok');
  assert.deepEqual(values(join(path, 'hub.db')), ['before']);
});

for (const defect of ['missing core', 'missing module', 'zero bytes', 'corrupt']) {
  void test(`${defect} is rejected and replaced by ensureToday`, async (t) => {
    const { path, service, core } = await fixture(t);
    service.add('memo', core);
    assert.equal((await service.run()).status, 'ok');
    if (defect === 'missing core') await rm(join(path, 'hub.db'));
    if (defect === 'missing module') await rm(join(path, 'modules', 'memo.db'));
    if (defect === 'zero bytes') await writeFile(join(path, 'hub.db'), '');
    if (defect === 'corrupt') await writeFile(join(path, 'hub.db'), 'invalid sqlite fixture');
    assert.deepEqual(await service.state(), failure);
    await service.ensureToday();
    assert.equal((await service.state()).status, 'ok');
    assert.deepEqual(values(join(path, 'hub.db')), ['before']);
    assert.deepEqual(values(join(path, 'modules', 'memo.db')), ['before']);
  });
}

void test('module hub stays separate, same-day validity skips a copy and new registration requires one', async (t) => {
  let copies = 0;
  const { service, core, path } = await fixture(t, {
    operations: {
      backup: async (...args) => {
        copies++;
        return backup(...args);
      },
    },
  });
  service.add('hub', core);
  service.add('memo', core);
  await service.ensureToday();
  assert.equal(copies, 3);
  assert.deepEqual(values(join(path, 'hub.db')), ['before']);
  assert.deepEqual(values(join(path, 'modules', 'hub.db')), ['before']);
  await service.ensureToday();
  assert.equal(copies, 3);
  service.add('new', core);
  assert.deepEqual(await service.state(), failure);
  await service.ensureToday();
  assert.equal(copies, 7);
  assert.equal((await service.state()).status, 'ok');
  assert.deepEqual(values(join(path, 'modules', 'new.db')), ['before']);
});

void test('registration during a copy is deferred to the next eligibility check', async (t) => {
  let copies = 0;
  let register = () => {};
  const { service, core, path } = await fixture(t, {
    operations: {
      backup: async (...args) => {
        copies++;
        const result = await backup(...args);
        register();
        return result;
      },
    },
  });
  register = () => service.add('new', core);
  assert.deepEqual(await service.run(), failure);
  assert.equal(copies, 1);
  assert.deepEqual(await readdir(join(path, 'modules')), []);
  await service.ensureToday();
  assert.equal(copies, 3);
  assert.equal((await service.state()).status, 'ok');
});

void test('a missing root permits a first copy; an unreadable root remains a failure and is retryable', async (t) => {
  const { service, dir } = await fixture(t);
  assert.deepEqual(await service.state(), { status: 'never' });
  await mkdir(dir);
  await chmod(dir, 0);
  try {
    assert.deepEqual(await service.state(), failure);
    await service.ensureToday();
    assert.deepEqual(await service.state(), failure);
  } finally {
    await chmod(dir, 0o700);
  }
  await service.ensureToday();
  assert.equal((await service.state()).status, 'ok');
});

for (const kind of ['root', 'ancestor', 'date', 'database', 'subdirectory', 'partial', 'previous', 'date file']) {
  void test(`unsafe ${kind} never validates or writes outside the backup root`, async (t) => {
    const { service, root, dir, path, init } = await fixture(t);
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'sentinel'), 'unchanged');
    await mkdir(join(outside, `${date}.partial`));
    await writeFile(join(outside, `${date}.partial`, 'sentinel'), 'unchanged');
    let target = service;
    if (kind === 'root') await symlink(outside, dir);
    else if (kind === 'ancestor') {
      await symlink(outside, dir);
      target = createBackup({ ...init, dir: join(dir, 'nested') });
    } else {
      await mkdir(dir);
      if (kind === 'date') await symlink(outside, path);
      else if (kind === 'date file') await writeFile(path, 'unchanged');
      else if (kind === 'partial') await symlink(outside, `${path}.partial`);
      else if (kind === 'previous') await symlink(outside, `${path}.previous`);
      else {
        await service.run();
        if (kind === 'database') {
          await rm(join(path, 'hub.db'));
          await symlink(join(outside, 'sentinel'), join(path, 'hub.db'));
        } else {
          await rm(join(path, 'modules'), { recursive: true });
          await symlink(outside, join(path, 'modules'));
        }
      }
    }
    if (kind !== 'partial') assert.deepEqual(await target.state(), failure);
    assert.deepEqual(await target.run(), failure);
    assert.deepEqual((await readdir(outside)).toSorted(), [`${date}.partial`, 'sentinel']);
    assert.equal(await readFile(join(outside, `${date}.partial`, 'sentinel'), 'utf8'), 'unchanged');
    assert.equal(await readFile(join(outside, 'sentinel'), 'utf8'), 'unchanged');
    await target.close();
  });
}

for (const point of [
  'copy',
  'integrity',
  'first rename',
  'publication',
  'published integrity',
  'rollback',
  'cleanup',
  'prune',
]) {
  void test(`${point} failure retains a usable copy, reports safely and permits recovery`, async (t) => {
    const { core, service, init, path, dir } = await fixture(t, { retention: { daily: 1, weekly: 0 } });
    assert.equal((await service.run()).status, 'ok');
    await mkdir(join(dir, '2026-11-26'));
    core.exec("insert into probe values ('after')");
    let broken = true;
    const failing = createBackup({
      ...init,
      operations: {
        backup: async (...args) => {
          if (broken && point === 'copy') throw new Error('private driver detail');
          const result = await backup(...args);
          if (broken && point === 'integrity') await writeFile(String(args[1]), 'corrupt');
          return result;
        },
        rename: async (from, to) => {
          if (
            broken &&
            ((point === 'first rename' && String(to).endsWith('.previous')) ||
              ((point === 'publication' || point === 'rollback') && String(from).endsWith('.partial')) ||
              (point === 'rollback' && String(from).endsWith('.previous')))
          )
            throw new Error('private rename detail');
          await rename(from, to);
          if (broken && point === 'published integrity' && String(from).endsWith('.partial'))
            await writeFile(join(String(to), 'hub.db'), 'corrupt');
        },
        rm: async (target, options) => {
          if (
            broken &&
            ((point === 'prune' && String(target).endsWith('2026-11-26')) ||
              (point === 'cleanup' && String(target).endsWith('.previous')))
          )
            throw new Error('private cleanup detail');
          await rm(target, options);
        },
      },
    });
    assert.deepEqual(await failing.run(), failure);
    const publicationSucceeded = point === 'cleanup' || point === 'prune';
    const retained = point === 'rollback' ? `${path}.previous` : path;
    assert.deepEqual(values(join(retained, 'hub.db')), publicationSucceeded ? ['before', 'after'] : ['before']);
    assert.ok((await readdir(dir)).includes('2026-11-26'), 'no pruning before successful publication');
    if (point === 'rollback') assert.ok((await readdir(dir)).includes(`${date}.partial`));
    broken = false;
    await failing.ensureToday();
    assert.equal((await failing.state()).status, 'ok');
    assert.deepEqual(values(join(path, 'hub.db')), ['before', 'after']);
    assert.deepEqual(await readdir(dir), [date]);
    await failing.close();
  });
}

for (const phase of ['between renames', 'both valid', 'invalid published', 'both invalid']) {
  void test(`restart recovery is deterministic: ${phase}`, async (t) => {
    const { service, core, init, path, dir } = await fixture(t);
    await service.run();
    await rename(path, `${path}.previous`);
    if (phase !== 'between renames') {
      await mkdir(join(path, 'modules'), { recursive: true });
      if (phase === 'both valid') {
        core.exec("insert into probe values ('new')");
        await backup(core, join(path, 'hub.db'));
      } else await writeFile(join(path, 'hub.db'), 'corrupt');
    }
    if (phase === 'both invalid') await writeFile(join(`${path}.previous`, 'hub.db'), 'corrupt');
    const restarted = createBackup(init);
    if (phase === 'both invalid') {
      assert.deepEqual(await restarted.state(), failure);
      assert.deepEqual(await restarted.run(), failure);
      assert.deepEqual(await readdir(dir), [date, `${date}.previous`]);
    } else {
      assert.equal((await restarted.state()).status, 'ok');
      assert.deepEqual(values(join(path, 'hub.db')), phase === 'both valid' ? ['before', 'new'] : ['before']);
      assert.deepEqual(await readdir(dir), [date]);
    }
    await restarted.close();
  });
}

void test('validation opens read-only, never creates missing files, and closes successful and corrupt handles', async (t) => {
  const { root, path, service } = await fixture(t);
  const validationHandles: DatabaseSync[] = [];
  // oxlint-disable-next-line typescript/unbound-method -- The mock calls the original with its database handle.
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
    if (sql === 'PRAGMA integrity_check') validationHandles.push(this);
    return prepare.call(this, sql);
  });
  assert.throws(() => new DatabaseSync(join(root, 'missing.db'), { readOnly: true }));
  await assert.rejects(lstat(join(root, 'missing.db')), { code: 'ENOENT' });
  await service.run();
  const readonly = new DatabaseSync(join(path, 'hub.db'), { readOnly: true });
  try {
    assert.equal(readonly.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    assert.throws(() => readonly.exec("insert into probe values ('forbidden')"));
  } finally {
    readonly.close();
  }
  assert.equal(readonly.isOpen, false);
  assert.equal((await service.state()).status, 'ok');
  await writeFile(join(path, 'hub.db'), 'corrupt');
  assert.deepEqual(await service.state(), failure);
  await service.ensureToday();
  assert.equal((await service.state()).status, 'ok');
  assert.ok(validationHandles.length >= 5);
  assert.ok(validationHandles.every((db) => !db.isOpen));
});

void test('concurrent daily/manual requests coalesce, readers wait for publication and close waits for validation', async (t) => {
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = () => {};
  const copying = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let copies = 0;
  const { service } = await fixture(t, {
    operations: {
      backup: async (...args) => {
        copies++;
        entered();
        await blocked;
        return backup(...args);
      },
    },
  });
  const first = service.run();
  await copying;
  const daily = service.ensureToday();
  const second = service.run();
  assert.equal(first, second);
  const reading = service.state();
  let closed = false;
  const closing = service.close().then(() => {
    closed = true;
  });
  await Promise.resolve();
  assert.equal(closed, false);
  release();
  assert.equal((await first).status, 'ok');
  await daily;
  assert.equal((await reading).status, 'ok');
  await closing;
  assert.equal(copies, 1);
});

void test('disabled service has no filesystem effects and module names cannot escape the backup root', async (t) => {
  const { service, dir } = await fixture(t, { enabled: false });
  assert.deepEqual(await service.run(), { status: 'off' });
  await service.ensureToday();
  assert.deepEqual(await service.state(), { status: 'off' });
  await assert.rejects(lstat(dir), { code: 'ENOENT' });
  const db = new DatabaseSync(':memory:');
  try {
    assert.throws(() => service.add('../escape', db), /Invalid module name/);
  } finally {
    db.close();
  }
});

void test('verified core/module backups restore through normal database helpers without changing sources', async (t) => {
  const { root, dir, handles } = await fixture(t);
  const core = openDb(join(root, 'source', 'hub.db'));
  const migrations = join(root, 'drizzle');
  await mkdir(join(migrations, '20261127000000_probe'), { recursive: true });
  await writeFile(join(migrations, '20261127000000_probe', 'migration.sql'), 'create table probe (value text);');
  const module = openDatabase(join(root, 'source', 'modules', 'memo.db'), migrations);
  handles.push(module.$client, core.$client);
  core.$client.exec("insert into agents (name, token_hash, created_at) values ('before', 'fixture-before', 1)");
  module.$client.exec("insert into probe values ('before')");
  const service = createBackup({
    dbPath: join(root, 'source', 'hub.db'),
    core: core.$client,
    dir,
    now: () => new Date(2026, 10, 27),
  });
  service.add('memo', module.$client);
  assert.equal((await service.run()).status, 'ok');
  core.$client.exec("insert into agents (name, token_hash, created_at) values ('after', 'fixture-after', 2)");
  module.$client.exec("insert into probe values ('after')");
  const restoredDir = join(root, 'restored');
  await mkdir(join(restoredDir, 'modules'), { recursive: true });
  await copyFile(join(dir, date, 'hub.db'), join(restoredDir, 'hub.db'));
  await copyFile(join(dir, date, 'modules', 'memo.db'), join(restoredDir, 'modules', 'memo.db'));
  const restored = openDb(join(restoredDir, 'hub.db'));
  const restoredModule = openDatabase(join(restoredDir, 'modules', 'memo.db'), migrations);
  try {
    assert.deepEqual(
      restored.$client
        .prepare('select name from agents order by id')
        .all()
        .map((row) => row.name),
      ['before'],
    );
    assert.deepEqual(
      restoredModule.$client
        .prepare('select value from probe')
        .all()
        .map((row) => row.value),
      ['before'],
    );
    assert.deepEqual(
      core.$client
        .prepare('select name from agents order by id')
        .all()
        .map((row) => row.name),
      ['before', 'after'],
    );
    assert.deepEqual(
      module.$client
        .prepare('select value from probe')
        .all()
        .map((row) => row.value),
      ['before', 'after'],
    );
  } finally {
    restored.$client.close();
    restoredModule.$client.close();
    await service.close();
  }
});

void test('retained count includes unchecked historical dates, while non-date entries are ignored', async (t) => {
  const { service, dir } = await fixture(t);
  await service.run();
  await mkdir(join(dir, '2026-11-26'));
  await writeFile(join(dir, 'notes'), 'untouched');
  const state = await service.state();
  assert.equal(state.status, 'ok');
  if (state.status !== 'ok') assert.fail('expected verified newest copy');
  assert.equal(state.copies, 2);
  assert.ok(state.bytes > 0);
  assert.equal(await readFile(join(dir, 'notes'), 'utf8'), 'untouched');
});

void test('without a supplied core handle only registered module databases are required', async (t) => {
  const { core, init, path } = await fixture(t);
  const service = createBackup({ ...init, core: undefined });
  service.add('memo', core);
  assert.equal((await service.run()).status, 'ok');
  await assert.rejects(lstat(join(path, 'hub.db')), { code: 'ENOENT' });
  assert.deepEqual(values(join(path, 'modules', 'memo.db')), ['before']);
  await service.close();
});
