import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { openDatabase } from './index.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'hub-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const migrations = join(root, 'drizzle');
  await migration(migrations, '20260101000000_initial', 'CREATE TABLE records (value TEXT);');
  const path = join(root, 'data.db');
  const db = openDatabase(path, migrations);
  db.$client.exec("INSERT INTO records VALUES ('original');");
  db.$client.close();
  return { root, migrations, path };
}

async function migration(folder: string, name: string, sql: string) {
  await mkdir(join(folder, name), { recursive: true });
  await writeFile(join(folder, name, 'migration.sql'), sql);
}

async function snapshots(root: string) {
  return (await readdir(root)).filter((name) => name.startsWith('data.db.pre-migrate-')).toSorted();
}

void test('a destructive migration retains a private, integral snapshot including committed WAL rows', async (t) => {
  const { root, migrations, path } = await fixture(t);
  const writer = new DatabaseSync(path);
  t.after(() => writer.close());
  writer.exec("PRAGMA journal_mode = WAL; INSERT INTO records VALUES ('latest');");
  assert.ok((await stat(`${path}-wal`)).size > 0);
  await migration(migrations, '20260102000000_remove', 'DROP TABLE records;');
  const db = openDatabase(path, migrations);
  t.after(() => db.$client.close());
  assert.throws(() => db.$client.prepare('SELECT * FROM records'));
  const copies = await snapshots(root);
  assert.equal(copies.length, 1);
  const directory = join(root, copies[0] ?? 'missing');
  const file = join(directory, 'snapshot.db');
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const saved = new DatabaseSync(file, { readOnly: true });
  t.after(() => saved.close());
  assert.deepEqual(
    saved
      .prepare('SELECT value FROM records ORDER BY rowid')
      .all()
      .map((row) => row.value),
    ['original', 'latest'],
  );
  assert.equal(saved.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  assert.equal(saved.prepare('SELECT count(*) AS count FROM __drizzle_migrations').get()?.count, 1);
});

void test('fresh, in-memory and up-to-date databases do not create snapshots', async (t) => {
  const { root, migrations, path } = await fixture(t);
  const current = openDatabase(path, migrations);
  current.$client.close();
  const memory = openDatabase(':memory:', migrations);
  memory.$client.close();
  const empty = join(root, 'empty.db');
  await writeFile(empty, '');
  const fresh = openDatabase(empty, migrations);
  fresh.$client.close();
  assert.deepEqual((await readdir(root)).toSorted(), ['data.db', 'drizzle', 'empty.db']);
});

for (const failure of ['copy', 'integrity', 'invalid integrity']) {
  void test(`snapshot ${failure} failure stops before schema or journal-mode writes and closes handles`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hub-migration-failure-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const migrations = join(root, 'drizzle');
    await migration(migrations, '20260101000000_remove', 'DROP TABLE records;');
    const path = join(root, 'data.db');
    const initial = new DatabaseSync(path);
    initial.exec("CREATE TABLE records (value TEXT); INSERT INTO records VALUES ('original');");
    initial.close();
    // oxlint-disable-next-line typescript/unbound-method -- The mock calls the original with its database handle.
    const original = DatabaseSync.prototype.prepare;
    const close = t.mock.method(DatabaseSync.prototype, 'close');
    const prepare = t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
      if (
        (failure === 'copy' && sql === 'VACUUM INTO ?') ||
        (failure === 'integrity' && sql === 'PRAGMA integrity_check')
      )
        throw new Error('Fixture snapshot failure');
      const statement = original.call(this, sql);
      if (failure === 'invalid integrity' && sql === 'PRAGMA integrity_check')
        t.mock.method(statement, 'all', () => [{ integrity_check: 'fixture corruption' }]);
      return statement;
    });
    assert.throws(() => openDatabase(path, migrations), /Fixture snapshot failure|Invalid migration snapshot/);
    assert.equal(close.mock.callCount(), failure === 'copy' ? 1 : 2);
    prepare.mock.restore();
    const unchanged = new DatabaseSync(path, { readOnly: true });
    t.after(() => unchanged.close());
    assert.equal(unchanged.prepare('SELECT value FROM records').get()?.value, 'original');
    assert.equal(unchanged.prepare('PRAGMA journal_mode').get()?.journal_mode, 'delete');
    assert.equal(unchanged.prepare("SELECT 1 FROM sqlite_master WHERE name = '__drizzle_migrations'").get(), undefined);
    assert.deepEqual(await snapshots(root), []);
  });
}

void test('a failed migration retains its snapshot and retry never overwrites a previous recovery copy', async (t) => {
  const { root, migrations, path } = await fixture(t);
  const name = '20260102000000_change';
  await migration(migrations, name, 'DROP TABLE records; --> statement-breakpoint\nTHIS IS NOT SQL;');
  assert.throws(() => openDatabase(path, migrations));
  const first = (await snapshots(root))[0];
  assert.ok(first);
  const unchanged = new DatabaseSync(path);
  assert.equal(unchanged.prepare('SELECT value FROM records').get()?.value, 'original');
  unchanged.exec("INSERT INTO records VALUES ('retry');");
  unchanged.close();
  await migration(migrations, name, 'ALTER TABLE records ADD COLUMN reviewed INTEGER;');
  const retry = openDatabase(path, migrations);
  retry.$client.close();
  const copies = await snapshots(root);
  assert.equal(copies.length, 2);
  for (const copy of copies) {
    const saved = new DatabaseSync(join(root, copy, 'snapshot.db'), { readOnly: true });
    try {
      assert.equal(saved.prepare('SELECT count(*) AS count FROM records').get()?.count, copy === first ? 1 : 2);
      assert.equal(saved.prepare('PRAGMA table_info(records)').all().length, 1);
    } finally {
      saved.close();
    }
  }
  const current = openDatabase(path, migrations);
  current.$client.close();
  assert.deepEqual(await snapshots(root), copies);
});

void test('legacy journal upgrades are snapshotted even with no pending SQL migration', async (t) => {
  const { root, migrations, path } = await fixture(t);
  const legacy = new DatabaseSync(path);
  legacy.exec(
    'ALTER TABLE __drizzle_migrations DROP COLUMN name; ALTER TABLE __drizzle_migrations DROP COLUMN applied_at;',
  );
  legacy.close();
  const upgraded = openDatabase(path, migrations);
  assert.ok(
    upgraded.$client
      .prepare('PRAGMA table_info(__drizzle_migrations)')
      .all()
      .some((row) => row.name === 'name'),
  );
  upgraded.$client.close();
  const copies = await snapshots(root);
  assert.equal(copies.length, 1);
  const saved = new DatabaseSync(join(root, copies[0] ?? 'missing', 'snapshot.db'), { readOnly: true });
  t.after(() => saved.close());
  assert.equal(
    saved
      .prepare('PRAGMA table_info(__drizzle_migrations)')
      .all()
      .some((row) => row.name === 'name'),
    false,
  );
  assert.equal(saved.prepare('SELECT value FROM records').get()?.value, 'original');
});

void test('module recovery copies stay next to their own database, separate from the core', async (t) => {
  const { root, migrations, path } = await fixture(t);
  const modulePath = join(root, 'modules', 'memo.db');
  const module = openDatabase(modulePath, migrations);
  module.$client.exec("INSERT INTO records VALUES ('module');");
  module.$client.close();
  await migration(migrations, '20260102000000_remove', 'DROP TABLE records;');
  for (const file of [path, modulePath]) openDatabase(file, migrations).$client.close();
  const coreCopies = await snapshots(root);
  const moduleCopies = (await readdir(join(root, 'modules'))).filter((name) => name.startsWith('memo.db.pre-migrate-'));
  assert.equal(coreCopies.length, 1);
  assert.equal(moduleCopies.length, 1);
  const saved = new DatabaseSync(join(root, 'modules', moduleCopies[0] ?? 'missing', 'snapshot.db'), {
    readOnly: true,
  });
  t.after(() => saved.close());
  assert.equal(saved.prepare('SELECT value FROM records').get()?.value, 'module');
});
