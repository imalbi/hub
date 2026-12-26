import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { coreConfigSchema } from './config-schema.ts';
import type { ReplicaManifest } from './replica-archive.ts';
import {
  applyPendingRestore,
  clearFallbackNotice,
  fallbackDbPath,
  fallbackDirPath,
  fallbackFilePath,
  fallbackNoticeFilePath,
  prepareSecondaryBoot,
  prepareServerBoot,
  primaryReplicasDirPath,
  restorePendingDirPath,
} from './replica-boot.ts';

async function sha256(path: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
}

function createSqliteWithNote(path: string, value: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    db.prepare('INSERT INTO notes (body) VALUES (?)').run(value);
  } finally {
    db.close();
  }
}

function readNotes(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare('SELECT body FROM notes ORDER BY id').all();
    return rows.map((row) => String(row.body));
  } finally {
    db.close();
  }
}

async function buildManifest(dir: string, files: string[]): Promise<ReplicaManifest> {
  const entries = [];
  for (const name of files) {
    const full = join(dir, name);
    const info = await stat(full);
    entries.push({
      name,
      sha256: await sha256(full),
      bytes: info.size,
      dataVersion: 1,
    });
  }
  return { version: 1, generatedAt: 1_700_000_000_000, files: entries };
}

void test('applyPendingRestore swaps staged DBs into place, clears wal/shm, and keeps old files in dated backup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-boot-swap-'));
  try {
    const dbPath = join(dir, 'hub.db');
    const modDir = join(dir, 'modules');
    await mkdir(modDir, { recursive: true });
    createSqliteWithNote(dbPath, 'old-primary');
    createSqliteWithNote(join(modDir, 'notes.db'), 'old-module');
    await writeFile(`${dbPath}-wal`, 'stale-wal');
    await writeFile(`${dbPath}-shm`, 'stale-shm');

    const pendingDir = restorePendingDirPath(dbPath);
    await mkdir(join(pendingDir, 'modules'), { recursive: true });
    createSqliteWithNote(join(pendingDir, 'hub.db'), 'restored-from-pc');
    createSqliteWithNote(join(pendingDir, 'modules', 'notes.db'), 'restored-module');
    const manifest = await buildManifest(pendingDir, ['hub.db', 'modules/notes.db']);
    await writeFile(join(pendingDir, 'manifest.json'), JSON.stringify(manifest));

    const result = await applyPendingRestore({
      dbPath,
      now: () => new Date(Date.UTC(2026, 11, 8, 12, 0, 0)),
    });

    assert.equal(result.applied, true);
    assert.equal(result.backupFolder, '2026-12-08');
    assert.deepEqual(readNotes(dbPath), ['restored-from-pc']);
    assert.deepEqual(readNotes(join(modDir, 'notes.db')), ['restored-module']);
    assert.equal(existsSync(`${dbPath}-wal`), false);
    assert.equal(existsSync(`${dbPath}-shm`), false);
    assert.equal(existsSync(pendingDir), false);

    const backupPath = join(dir, 'backups', '2026-12-08');
    assert.deepEqual(readNotes(join(backupPath, 'hub.db')), ['old-primary']);
    assert.deepEqual(readNotes(join(backupPath, 'modules', 'notes.db')), ['old-module']);
    assert.equal(await readFile(join(backupPath, 'hub.db-wal'), 'utf8'), 'stale-wal');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test('applyPendingRestore recovers after crash mid-swap without losing either copy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-boot-crash-'));
  try {
    const dbPath = join(dir, 'hub.db');
    const modDir = join(dir, 'modules');
    await mkdir(modDir, { recursive: true });
    createSqliteWithNote(dbPath, 'live-before-crash');
    createSqliteWithNote(join(modDir, 'notes.db'), 'live-module-before-crash');

    const pendingDir = restorePendingDirPath(dbPath);
    await mkdir(join(pendingDir, 'modules'), { recursive: true });
    createSqliteWithNote(join(pendingDir, 'hub.db'), 'staged-new');
    createSqliteWithNote(join(pendingDir, 'modules', 'notes.db'), 'staged-module-new');
    const manifest = await buildManifest(pendingDir, ['hub.db', 'modules/notes.db']);
    await writeFile(join(pendingDir, 'manifest.json'), JSON.stringify(manifest));

    // Simulate a crash right after dated backup finished and hub.db started restoring, before modules/notes.db copied.
    const backupDir = join(dir, 'backups', '2026-12-08');
    await mkdir(join(backupDir, 'modules'), { recursive: true });
    createSqliteWithNote(join(backupDir, 'hub.db'), 'live-before-crash');
    createSqliteWithNote(join(backupDir, 'modules', 'notes.db'), 'live-module-before-crash');
    await writeFile(
      join(pendingDir, '.backup-done'),
      JSON.stringify({ backupFolder: '2026-12-08', at: 1_700_000_000_000 }),
    );
    createSqliteWithNote(dbPath, 'staged-new');
    await writeFile(join(modDir, 'notes.db.restoring'), 'partial-interrupt');

    const result = await applyPendingRestore({
      dbPath,
      now: () => new Date(Date.UTC(2026, 11, 8, 12, 5, 0)),
    });

    assert.equal(result.applied, true);
    assert.equal(result.backupFolder, '2026-12-08');
    assert.deepEqual(readNotes(dbPath), ['staged-new']);
    assert.deepEqual(readNotes(join(modDir, 'notes.db')), ['staged-module-new']);
    assert.deepEqual(readNotes(join(backupDir, 'hub.db')), ['live-before-crash']);
    assert.deepEqual(readNotes(join(backupDir, 'modules', 'notes.db')), ['live-module-before-crash']);
    assert.equal(existsSync(pendingDir), false);
    assert.equal(existsSync(join(modDir, 'notes.db.restoring')), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test('applyPendingRestore recovers after crash before .backup-done without clobbering existing daily backup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-boot-pre-backup-crash-'));
  try {
    const dbPath = join(dir, 'hub.db');
    createSqliteWithNote(dbPath, 'live-copy');

    const dailyBackup = join(dir, 'backups', '2026-12-08');
    await mkdir(dailyBackup, { recursive: true });
    createSqliteWithNote(join(dailyBackup, 'hub.db'), 'earlier-daily-backup');
    await mkdir(`${dailyBackup}-pre-restore.partial`, { recursive: true });
    await writeFile(join(`${dailyBackup}-pre-restore.partial`, 'hub.db'), 'truncated');

    const pendingDir = restorePendingDirPath(dbPath);
    await mkdir(pendingDir, { recursive: true });
    createSqliteWithNote(join(pendingDir, 'hub.db'), 'restored-copy');
    const manifest = await buildManifest(pendingDir, ['hub.db']);
    await writeFile(join(pendingDir, 'manifest.json'), JSON.stringify(manifest));

    const result = await applyPendingRestore({
      dbPath,
      now: () => new Date(Date.UTC(2026, 11, 8, 12, 10, 0)),
    });

    assert.equal(result.applied, true);
    assert.equal(result.backupFolder, '2026-12-08-pre-restore');
    assert.deepEqual(readNotes(dbPath), ['restored-copy']);
    assert.deepEqual(readNotes(join(dailyBackup, 'hub.db')), ['earlier-daily-backup']);
    assert.deepEqual(readNotes(join(dir, 'backups', '2026-12-08-pre-restore', 'hub.db')), ['live-copy']);
    assert.equal(existsSync(`${dailyBackup}-pre-restore.partial`), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test('prepareSecondaryBoot copies verified replica into fallback/ and preserves fallback writes across reboots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-boot-secondary-'));
  try {
    const dbPath = join(dir, 'hub.db');
    const secondaryConfig = coreConfigSchema.parse({
      server: {
        role: 'secondary',
        nodeId: 'pc',
        primary: { url: 'http://127.0.0.1:4180', tokenFile: join(dir, 'node.token') },
      },
    });

    const replicaFolder = '20261208T100000000Z';
    const replicaDir = join(primaryReplicasDirPath(dbPath), replicaFolder);
    await mkdir(join(replicaDir, 'modules'), { recursive: true });
    createSqliteWithNote(join(replicaDir, 'hub.db'), 'replicated-main');
    createSqliteWithNote(join(replicaDir, 'modules', 'notes.db'), 'replicated-mod');
    const manifest = await buildManifest(replicaDir, ['hub.db', 'modules/notes.db']);
    await writeFile(join(replicaDir, 'manifest.json'), JSON.stringify(manifest));

    await writeFile(
      fallbackFilePath(dbPath),
      JSON.stringify({
        version: 1,
        since: 1_700_000_060_000,
        replicaFolder,
        replicaAt: 1_700_000_000_000,
        manifest,
      }),
    );

    const firstBoot = await prepareServerBoot({ dbPath, config: secondaryConfig });
    assert.equal(firstBoot.dbPath, fallbackDbPath(dbPath));
    assert.equal(firstBoot.config.server.role, 'standalone');
    assert.equal(firstBoot.config.server.primary, undefined);
    assert.ok(firstBoot.fallback);
    assert.equal(firstBoot.fallback.replicaFolder, replicaFolder);
    assert.equal(firstBoot.fallback.returnToUrl, 'http://127.0.0.1:4180');
    assert.deepEqual(readNotes(firstBoot.dbPath), ['replicated-main']);
    assert.deepEqual(readNotes(join(fallbackDirPath(dbPath), 'modules', 'notes.db')), ['replicated-mod']);

    // Simulate user writing a note during fallback, then rebooting while still in fallback.
    createSqliteWithNote(firstBoot.dbPath, 'written-during-fallback');
    const secondBoot = await prepareSecondaryBoot({ dbPath, config: secondaryConfig });
    assert.deepEqual(readNotes(secondBoot.dbPath), ['replicated-main', 'written-during-fallback']);

    // Normal boot after leaving fallback cleans orphaned fallback/ and loads notice if present.
    await rm(fallbackFilePath(dbPath));
    await writeFile(
      fallbackNoticeFilePath(dbPath),
      JSON.stringify({
        version: 1,
        backupDate: '2026-12-08',
        backupFolder: '/tmp/backups/2026-12-08-fallback',
        at: 1_700_000_120_000,
      }),
    );
    const normalBoot = await prepareSecondaryBoot({ dbPath, config: secondaryConfig });
    assert.equal(normalBoot.dbPath, dbPath);
    assert.equal(normalBoot.config.server.role, 'secondary');
    assert.equal(normalBoot.fallback, undefined);
    assert.equal(normalBoot.fallbackNotice?.backupDate, '2026-12-08');
    assert.equal(existsSync(fallbackDirPath(dbPath)), false);

    await clearFallbackNotice(dbPath);
    assert.equal(existsSync(fallbackNoticeFilePath(dbPath)), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test('a fallback folder left without its marker (after a push) is kept in the backups, never deleted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-boot-leftover-'));
  try {
    const dbPath = join(dir, 'hub.db');
    const secondaryConfig = coreConfigSchema.parse({
      server: {
        role: 'secondary',
        nodeId: 'pc',
        primary: { url: 'http://127.0.0.1:4180', tokenFile: join(dir, 'node.token') },
      },
    });
    await mkdir(fallbackDirPath(dbPath), { recursive: true });
    createSqliteWithNote(fallbackDbPath(dbPath), 'written-after-push-snapshot');

    const result = await prepareSecondaryBoot({ dbPath, config: secondaryConfig });

    assert.equal(result.dbPath, dbPath);
    assert.equal(existsSync(fallbackDirPath(dbPath)), false);
    const kept = (await readdir(join(dir, 'backups'))).filter((name) => name.includes('-fallback-'));
    assert.equal(kept.length, 1);
    assert.deepEqual(readNotes(join(dir, 'backups', kept[0] ?? '', 'hub.db')), ['written-after-push-snapshot']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function writeThemeChoice(path: string, choice: string | null, updatedAt = 1): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS theme_choice (id integer PRIMARY KEY, choice text NOT NULL, updated_at integer NOT NULL)',
    );
    db.exec('DELETE FROM theme_choice');
    if (choice !== null) db.prepare('INSERT INTO theme_choice VALUES (1, ?, ?)').run(choice, updatedAt);
  } finally {
    db.close();
  }
}

function readThemeChoice(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare('SELECT choice FROM theme_choice')
      .all()
      .map((row) => String(row.choice));
  } finally {
    db.close();
  }
}

/** Boots a fallback from a replica holding `replica` as its theme row, on a PC holding `own` (undefined: no table). */
async function bootFallbackWithThemes(
  own: string | null | undefined,
  replica: string | null,
  check: (fallbackDb: string, reboot: () => Promise<unknown>) => Promise<void> | void,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'hub-boot-theme-'));
  try {
    const dbPath = join(dir, 'hub.db');
    const config = coreConfigSchema.parse({
      server: { role: 'secondary', nodeId: 'pc', primary: { url: 'http://127.0.0.1:4180' } },
    });
    createSqliteWithNote(dbPath, 'pc');
    if (own !== undefined) writeThemeChoice(dbPath, own);

    const replicaFolder = '20261208T100000000Z';
    const replicaDir = join(primaryReplicasDirPath(dbPath), replicaFolder);
    await mkdir(replicaDir, { recursive: true });
    createSqliteWithNote(join(replicaDir, 'hub.db'), 'primary');
    writeThemeChoice(join(replicaDir, 'hub.db'), replica);
    const manifest = await buildManifest(replicaDir, ['hub.db']);
    const marker = { version: 1, since: 1, replicaFolder, replicaAt: 1, manifest };
    await writeFile(fallbackFilePath(dbPath), JSON.stringify(marker));

    const reboot = () => prepareSecondaryBoot({ dbPath, config });
    await reboot();
    await check(fallbackDbPath(dbPath), reboot);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

void test("fallback keeps the PC's shared theme, and one chosen during fallback survives a reboot", async () => {
  await bootFallbackWithThemes('own-theme', null, async (fallbackDb, reboot) => {
    assert.deepEqual(readThemeChoice(fallbackDb), ['own-theme']);
    writeThemeChoice(fallbackDb, 'chosen-in-fallback');
    await reboot();
    assert.deepEqual(readThemeChoice(fallbackDb), ['chosen-in-fallback']);
  });
});

for (const [name, own, chosenAt, expected] of [
  ['chosen during the fallback comes back to the PC', 'own-theme', 5, 'chosen-in-fallback'],
  ['chosen by a PC that shared none comes back too', null, 5, 'chosen-in-fallback'],
  ['older than the one on the PC does not replace it', 'own-theme', 0, 'own-theme'],
] as const)
  void test(`a theme ${name}`, async () => {
    await bootFallbackWithThemes(own, null, async (fallbackDb, reboot) => {
      const pcDb = join(dirname(dirname(fallbackDb)), 'hub.db');
      writeThemeChoice(fallbackDb, 'chosen-in-fallback', chosenAt);
      // The restore was pushed: the marker is gone and the next boot is the normal one.
      await rm(fallbackFilePath(pcDb));
      await reboot();
      assert.deepEqual(readThemeChoice(pcDb), [expected]);
    });
  });

void test('a PC that shares no theme drops a stale row carried by the server copy', async () => {
  await bootFallbackWithThemes(null, 'stale-theme', (fallbackDb) => {
    assert.deepEqual(readThemeChoice(fallbackDb), []);
  });
});

void test('a PC database with no theme table leaves the fallback copy as it was', async () => {
  await bootFallbackWithThemes(undefined, 'server-row', (fallbackDb) => {
    assert.deepEqual(readThemeChoice(fallbackDb), ['server-row']);
  });
});
