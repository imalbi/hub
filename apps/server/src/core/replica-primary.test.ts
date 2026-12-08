import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createBackup } from './backup.ts';
import { extractReplicaArchive, manifestsMatch } from './replica-archive.ts';
import { restorePendingDirPath, restorePendingPartialDirPath } from './replica-boot.ts';
import { createReplicaPrimary, StageRestoreError } from './replica-primary.ts';

void test('replica primary builds snapshot for core + modules, caches when unchanged, and rebuilds on same- or cross-connection write', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-rep-primary-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dbPath = join(root, 'hub.db');
  await mkdir(join(root, 'modules'), { recursive: true });
  const core = new DatabaseSync(dbPath);
  core.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);');
  core.prepare('INSERT INTO items (body) VALUES (?)').run('first');

  const notesPath = join(root, 'modules', 'notes.db');
  const notes = new DatabaseSync(notesPath);
  notes.exec('PRAGMA journal_mode = WAL; CREATE TABLE note (id INTEGER PRIMARY KEY, text TEXT);');
  notes.prepare('INSERT INTO note (text) VALUES (?)').run('hello');

  // Place sensitive files next to the databases to prove they are never included.
  await writeFile(join(root, 'config.local.json'), '{"secret":"no"}');
  await writeFile(join(root, 'node-token'), 'super-secret-token');

  t.after(() => {
    core.close();
    notes.close();
  });

  const bkp = createBackup({ dbPath, core });
  bkp.add('notes', notes);

  let backupCalls = 0;
  let clockMs = 1_000_000;
  const primary = createReplicaPrimary({
    dbPath,
    sources: () => bkp.sources(),
    now: () => new Date(clockMs),
    backupOp: (src, dst) => {
      backupCalls += 1;
      return backup(src, dst);
    },
  });

  const m1 = await primary.getManifest();
  assert.equal(backupCalls, 2);
  assert.deepEqual(
    m1.files.map((f) => f.name),
    ['hub.db', 'modules/notes.db'],
  );

  // Second read with no changes hits cache (no extra backup() calls).
  clockMs += 5_000;
  const m2 = await primary.getManifest();
  assert.equal(backupCalls, 2);
  assert.equal(m2.generatedAt, m1.generatedAt);

  // Same-connection write triggers rebuild.
  core.prepare('INSERT INTO items (body) VALUES (?)').run('second');
  const m3 = await primary.getManifest();
  assert.equal(backupCalls, 4);
  assert.equal(manifestsMatch(m1, m3), false);

  // Cross-connection write on module DB triggers rebuild.
  const external = new DatabaseSync(notesPath);
  try {
    external.prepare('INSERT INTO note (text) VALUES (?)').run('world');
  } finally {
    external.close();
  }
  const m4 = await primary.getManifest();
  assert.equal(backupCalls, 6);
  assert.equal(manifestsMatch(m3, m4), false);

  // Archive streams valid databases and excludes config.local.json / node-token.
  const { manifest: arcManifest, stream } = await primary.openArchive();
  assert.deepEqual(arcManifest, m4);
  const extractDir = join(root, 'extracted');
  await mkdir(extractDir, { recursive: true });
  const extracted = await extractReplicaArchive(stream, extractDir);
  assert.deepEqual(extracted.manifest, m4);
  assert.equal(existsSync(join(extractDir, 'config.local.json')), false);
  assert.equal(existsSync(join(extractDir, 'node-token')), false);

  const restoredNotes = new DatabaseSync(join(extractDir, 'modules', 'notes.db'), { readOnly: true });
  try {
    const rows = restoredNotes.prepare('SELECT text FROM note ORDER BY id').all();
    assert.deepEqual(
      rows.map((r) => r.text),
      ['hello', 'world'],
    );
  } finally {
    restoredNotes.close();
  }

  await primary.close();
  assert.equal(existsSync(join(root, '.replica-snapshot')), false);
});

void test('replica primary stageRestore stages valid archive, rejects tampered/oversized archives, and blocks conflicts', async (t) => {
  const srcRoot = await mkdtemp(join(tmpdir(), 'hub-stage-src-'));
  const destRoot = await mkdtemp(join(tmpdir(), 'hub-stage-dest-'));
  t.after(() =>
    Promise.all([rm(srcRoot, { recursive: true, force: true }), rm(destRoot, { recursive: true, force: true })]),
  );

  const srcDbPath = join(srcRoot, 'hub.db');
  const srcDb = new DatabaseSync(srcDbPath);
  srcDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);');
  srcDb.prepare('INSERT INTO items (body) VALUES (?)').run('pc-write');

  const destDbPath = join(destRoot, 'hub.db');
  const destDb = new DatabaseSync(destDbPath);
  destDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);');

  t.after(() => {
    srcDb.close();
    destDb.close();
  });

  const srcBackup = createBackup({ dbPath: srcDbPath, core: srcDb });
  const srcService = createReplicaPrimary({ dbPath: srcDbPath, sources: () => srcBackup.sources() });

  const destBackup = createBackup({ dbPath: destDbPath, core: destDb });
  const destService = createReplicaPrimary({ dbPath: destDbPath, sources: () => destBackup.sources() });

  const { stream: validStream } = await srcService.openArchive();
  const staged = await destService.stageRestore(validStream);
  assert.equal(staged.files, 1);
  assert.equal(existsSync(restorePendingDirPath(destDbPath)), true);
  assert.equal(existsSync(restorePendingPartialDirPath(destDbPath)), false);

  // Second restore while pending fails with 409 conflict.
  const { stream: conflictStream } = await srcService.openArchive();
  await assert.rejects(
    () => destService.stageRestore(conflictStream),
    (err: unknown) => err instanceof StageRestoreError && err.status === 409,
  );

  await rm(restorePendingDirPath(destDbPath), { recursive: true, force: true });

  // Oversized archive fails with 413 and cleans partial dir.
  const { stream: bigStream } = await srcService.openArchive();
  await assert.rejects(
    () => destService.stageRestore(bigStream, { maxBytes: 128 }),
    (err: unknown) => err instanceof StageRestoreError && err.status === 413,
  );
  assert.equal(existsSync(restorePendingPartialDirPath(destDbPath)), false);
  assert.equal(existsSync(restorePendingDirPath(destDbPath)), false);

  // Tampered/corrupt archive fails with 400 and cleans partial dir.
  async function* corruptBytes() {
    yield Buffer.from('NOT_A_VALID_ARCHIVE');
  }
  await assert.rejects(
    () => destService.stageRestore(corruptBytes()),
    (err: unknown) => err instanceof StageRestoreError && err.status === 400,
  );
  assert.equal(existsSync(restorePendingPartialDirPath(destDbPath)), false);
  assert.equal(existsSync(restorePendingDirPath(destDbPath)), false);

  await srcService.close();
  await destService.close();
});
