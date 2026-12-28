import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openDb } from '../apps/server/src/db/index.ts';
import { calendarEvents, devices, notes } from '../apps/server/src/db/schema.ts';
import { runRestoreDrill } from './restore-drill.ts';

function createFixtureBackup(
  root: string,
  {
    populate = true,
    corruptCore = false,
    corruptModule = false,
  }: { populate?: boolean; corruptCore?: boolean; corruptModule?: boolean } = {},
): string {
  const backupDir = join(root, '2026-12-08');
  mkdirSync(join(backupDir, 'modules'), { recursive: true });

  const corePath = join(backupDir, 'hub.db');
  if (corruptCore) {
    writeFileSync(corePath, 'not a valid sqlite database');
  } else {
    const db = openDb(corePath);
    try {
      if (populate) {
        const now = new Date();
        db.insert(notes)
          .values({
            id: 'note-1',
            text: 'Drill note',
            forDay: '2026-12-08',
            source: 'desk',
            createdAt: now,
            updatedAt: now,
          })
          .run();
        db.insert(calendarEvents)
          .values({
            id: 'evt-1',
            title: 'Drill event',
            day: '2026-12-08',
            kind: 'event',
            source: 'desk',
            createdAt: now,
            updatedAt: now,
          })
          .run();
        db.insert(devices)
          .values({
            name: 'Drill phone',
            tokenHash: 'hash-drill-device',
            scope: 'deck',
            createdAt: now,
            lastSeenAt: now,
          })
          .run();
      }
      db.$client.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      db.$client.close();
    }
  }

  const sampleModulePath = join(backupDir, 'modules', 'sample.db');
  if (corruptModule) {
    writeFileSync(sampleModulePath, 'corrupt module bytes');
  } else {
    const modDb = new DatabaseSync(sampleModulePath);
    try {
      modDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1, 'ok');");
    } finally {
      modDb.close();
    }
  }

  return backupDir;
}

void test('restore drill passes on a populated fixture backup, boots standalone server, reports counts, and cleans up temp dir', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hub-drill-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const backupDir = createFixtureBackup(root, { populate: true });

  let createdTempDir: string | undefined;
  const result = await runRestoreDrill({
    sourceDir: backupDir,
    requireNonEmpty: true,
    onTempDir: (dir) => {
      createdTempDir = dir;
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.health.role, 'standalone');
  assert.deepEqual(result.checkedDbs, ['hub.db', 'modules/sample.db']);
  assert.deepEqual(result.counts, { notes: 1, calendar: 1, devices: 1 });
  assert.ok(createdTempDir);
  assert.equal(existsSync(createdTempDir), false);
});

void test('restore drill allows empty tables by default and fails with --require-non-empty, always cleaning up', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hub-drill-empty-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const backupDir = createFixtureBackup(root, { populate: false });

  const allowed = await runRestoreDrill({ sourceDir: backupDir });
  assert.deepEqual(allowed.counts, { notes: 0, calendar: 0, devices: 0 });

  let createdTempDir: string | undefined;
  await assert.rejects(
    () =>
      runRestoreDrill({
        sourceDir: backupDir,
        requireNonEmpty: true,
        onTempDir: (dir) => {
          createdTempDir = dir;
        },
      }),
    /empty required table\(s\): notes, calendar, devices/,
  );
  assert.ok(createdTempDir);
  assert.equal(existsSync(createdTempDir), false);
});

void test('restore drill fails with a clear message on corrupt hub.db or module db and removes temp dir', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hub-drill-corrupt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const corruptCoreDir = createFixtureBackup(join(root, 'core'), { corruptCore: true });
  let tempCore: string | undefined;
  await assert.rejects(
    () =>
      runRestoreDrill({
        sourceDir: corruptCoreDir,
        onTempDir: (dir) => {
          tempCore = dir;
        },
      }),
    /Integrity check failed for hub\.db/,
  );
  assert.ok(tempCore);
  assert.equal(existsSync(tempCore), false);

  const corruptModDir = createFixtureBackup(join(root, 'mod'), { corruptModule: true });
  let tempMod: string | undefined;
  await assert.rejects(
    () =>
      runRestoreDrill({
        sourceDir: corruptModDir,
        onTempDir: (dir) => {
          tempMod = dir;
        },
      }),
    /Integrity check failed for modules\/sample\.db/,
  );
  assert.ok(tempMod);
  assert.equal(existsSync(tempMod), false);
});

void test('restore drill --restic invokes mocked restic restore and cleans up temp dir on success and failure', async () => {
  const calls: { binary: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const secretTool = (): string => 'invented\n';
  let tempSuccess: string | undefined;
  const result = await runRestoreDrill({
    restic: true,
    requireNonEmpty: true,
    secretTool,
    onTempDir: (dir) => {
      tempSuccess = dir;
    },
    exec: (binary, args, env) => {
      calls.push({ binary, args, env });
      const targetIndex = args.indexOf('--target');
      const targetDir = targetIndex >= 0 ? args[targetIndex + 1] : undefined;
      assert.ok(targetDir);
      createFixtureBackup(join(targetDir, 'backups'), { populate: true });
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.counts, { notes: 1, calendar: 1, devices: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.binary, 'restic');
  assert.equal(calls[0]?.args[0], 'restore');
  assert.equal(calls[0]?.args[1], 'latest');
  assert.equal(calls[0]?.args[2], '--target');
  assert.equal(calls[0]?.env.RESTIC_REPOSITORY, 's3:invented/hub-backup/hub');
  assert.equal(calls[0]?.env.AWS_ACCESS_KEY_ID, 'invented');
  assert.ok(tempSuccess);
  assert.equal(existsSync(tempSuccess), false);

  let tempFailure: string | undefined;
  await assert.rejects(
    () =>
      runRestoreDrill({
        restic: true,
        secretTool,
        onTempDir: (dir) => {
          tempFailure = dir;
        },
        exec: () => {
          throw new Error('restic repo unreachable');
        },
      }),
    /restic repo unreachable/,
  );
  assert.ok(tempFailure);
  assert.equal(existsSync(tempFailure), false);
});
