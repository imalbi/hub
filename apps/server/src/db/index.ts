import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrate } from 'drizzle-orm/node-sqlite/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';

const coreMigrations = fileURLToPath(new URL('../../drizzle', import.meta.url));

function needsSnapshot(client: DatabaseSync, migrations: ReturnType<typeof readMigrationFiles>) {
  if (client.prepare('PRAGMA page_count').get()?.page_count === 0) return false;
  if (!client.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get())
    return true;
  const columns = client.prepare('PRAGMA table_info(__drizzle_migrations)').all();
  // Drizzle upgrades legacy journals before applying migrations, so they need protection too.
  if (!columns.some((column) => column.name === 'name') || !columns.some((column) => column.name === 'applied_at'))
    return true;
  const applied = new Set(
    client
      .prepare('SELECT name FROM __drizzle_migrations')
      .all()
      .map((row) => row.name),
  );
  return migrations.some((migration) => !applied.has(migration.name));
}

function snapshotBeforeMigration(client: DatabaseSync, path: string) {
  const directory = mkdtempSync(`${path}.pre-migrate-`);
  const file = join(directory, 'snapshot.db');
  try {
    // VACUUM INTO is synchronous and includes committed WAL data without changing this API to async.
    client.prepare('VACUUM INTO ?').run(file);
    chmodSync(file, 0o600);
    const saved = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = saved.prepare('PRAGMA integrity_check').all();
      if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') throw new Error('Invalid migration snapshot');
    } finally {
      saved.close();
    }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Opens a SQLite file (or ':memory:') and applies the migrations of `migrationsFolder` before anything reads it.
 * A migration that throws closes the handle again, so a failed open never leaves a file locked.
 */
export function openDatabase(path: string, migrationsFolder: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = drizzle(path);
  try {
    // node:sqlite defaults to 0: a second writer (a script, a backup) would fail at once with "database is locked".
    db.$client.exec('PRAGMA busy_timeout = 5000;');
    const migrations = readMigrationFiles({ migrationsFolder });
    if (path !== ':memory:' && needsSnapshot(db.$client, migrations)) snapshotBeforeMigration(db.$client, path);
    db.$client.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    migrate(db, { migrationsFolder });
  } catch (error) {
    db.$client.close();
    throw error;
  }
  return db;
}

/** The core database: devices, layouts, themes, Pomodoro history. */
export function openDb(path: string) {
  return openDatabase(path, coreMigrations);
}

/** Opens an existing SQLite database strictly read-only with no migrations or writes. */
export function openReadOnlyDb(path: string) {
  return drizzle({ client: new DatabaseSync(path, { readOnly: true }) });
}

/** A module keeps its file next to the core one; with an in-memory core (tests, e2e) it stays in memory too. */
export function moduleDbPath(corePath: string, name: string) {
  return corePath === ':memory:' ? corePath : join(dirname(corePath), 'modules', `${name}.db`);
}

export type Db = ReturnType<typeof openDb>;
