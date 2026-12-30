import { lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { backup, DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { TRPCError } from '@trpc/server';
import PQueue from 'p-queue';
import { z } from 'zod';
import { moduleDbPath } from '../db/index.ts';
import { readOffsite } from './offsite.ts';
import type { ReplicaState } from './replica-archive.ts';
import { agentOrLoopbackProcedure, router } from './trpc.ts';

const DATE_FOLDER = /^\d{4}-\d{2}-\d{2}$/;
const HOUR_MS = 3_600_000;
/** The only failure text an answer carries: a driver message or a path could leak the folder layout. */
const FAILED = 'Copia non riuscita';

export type RetentionPolicy = {
  daily: number;
  weekly: number;
};

export const DEFAULT_RETENTION: RetentionPolicy = { daily: 7, weekly: 4 };

const DAY_MS = 86_400_000;

/** ISO week key (`YYYY-Www`) for a valid `YYYY-MM-DD` folder name, or undefined for invalid dates. */
function isoWeekKey(name: string): string | undefined {
  if (!DATE_FOLDER.test(name)) return undefined;
  const [yearText, monthText, dayText] = name.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) return undefined;
  const dayOfWeek = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayOfWeek);
  const isoYear = utc.getUTCFullYear();
  const week = Math.ceil(((utc.getTime() - Date.UTC(isoYear, 0, 1)) / DAY_MS + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, '0')}`;
}

/**
 * Grandfather-father-son retention: keep the newest `daily` dated backups plus the newest backup
 * of each of the last `weekly` ISO weeks (a week's newest backup counts even if already kept as daily).
 * Folders not named as a valid date are never listed for removal.
 */
export function planPrune(names: readonly string[], policy: RetentionPolicy = DEFAULT_RETENTION): string[] {
  const unique = new Set<string>();
  for (const name of names) {
    if (isoWeekKey(name) !== undefined) unique.add(name);
  }
  const dated = Array.from(unique).toSorted().toReversed();
  const daily = Math.max(0, Math.floor(policy.daily));
  const weekly = Math.max(0, Math.floor(policy.weekly));
  const keep = new Set<string>(dated.slice(0, daily));
  const seenWeeks = new Set<string>();
  for (const name of dated) {
    if (seenWeeks.size >= weekly) break;
    const week = isoWeekKey(name);
    if (!week || seenWeeks.has(week)) continue;
    seenWeeks.add(week);
    keep.add(name);
  }
  return dated.filter((name) => !keep.has(name));
}

/** The local day, `YYYY-MM-DD`: a copy per calendar day of the owner, not per UTC day. */
export function localDate(at: Date) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

export type BackupSource = {
  relPath: string;
  db: DatabaseSync;
  filePath: string | null;
};

/** `offsite` is the last copy outside home, `null` for never; absent when the service is off. */
type Elsewhere = { replica?: ReplicaState; offsite?: number | null };

export type BackupState = Elsewhere &
  (
    | { status: 'off' }
    | { status: 'never' }
    | { status: 'ok'; at: number; date: string; copies: number; bytes: number }
    | { status: 'failed'; error: string }
  );

type BackupOptions = {
  /** The core database path; `:memory:` turns the service off (tests, the e2e fake). */
  dbPath: string;
  /** The core database's open handle, copied as `hub.db`. */
  core?: DatabaseSync;
  enabled?: boolean;
  dir?: string;
  retention?: RetentionPolicy;
  now?: () => Date;
  /** Fixture-local failures at the copy/publication boundaries. */
  operations?: Partial<{ backup: typeof backup; rename: typeof rename; rm: typeof rm }>;
};

/** Modules hand their open source database over by name; validation opens only backup files. */
export function createBackup({
  dbPath,
  core,
  enabled = true,
  dir,
  retention = DEFAULT_RETENTION,
  now = () => new Date(),
  operations,
}: BackupOptions) {
  const off = !enabled || dbPath === ':memory:';
  const folder = resolve(dir ?? join(dirname(dbPath), 'backups'));
  const io = { backup, rename, rm, ...operations };
  const modules = new Map<string, DatabaseSync>();
  let running: Promise<BackupState> | undefined;
  // State reads and recovery share the copy's queue, so a reader cannot inspect a publication gap.
  const queue = new PQueue({ concurrency: 1 });
  let failed = false;

  async function info(path: string) {
    try {
      return await lstat(path);
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async function directory(path: string, missing = false) {
    const entry = await info(path);
    if ((!entry && !missing) || (entry && !entry.isDirectory())) throw new Error(FAILED);
    return entry;
  }

  // Check existing ancestors before mkdir, reading, or cleanup: even the configured root may be a link.
  async function root() {
    const ancestors = [folder];
    while (dirname(ancestors[0]) !== ancestors[0]) ancestors.unshift(dirname(ancestors[0]));
    for (const path of ancestors) await directory(path, true);
  }

  async function dates() {
    await root();
    if (!(await info(folder))) return [];
    const result: string[] = [];
    for (const name of await readdir(folder)) {
      if (!DATE_FOLDER.test(name)) continue;
      await directory(join(folder, name));
      result.push(name);
    }
    return result.toSorted();
  }

  async function bytesOf(path: string): Promise<number> {
    await directory(path);
    let total = 0;
    for (const name of await readdir(path)) {
      const full = join(path, name);
      const entry = await lstat(full);
      if (entry.isDirectory()) total += await bytesOf(full);
      else if (entry.isFile()) total += entry.size;
      else throw new Error(FAILED);
    }
    return total;
  }

  function expected(registered: ReadonlyMap<string, DatabaseSync>) {
    return [...(core ? ['hub.db'] : []), ...Array.from(registered.keys(), (name) => join('modules', `${name}.db`))];
  }

  async function verify(path: string, files = expected(modules)) {
    const bytes = await bytesOf(path);
    if (!files.length) throw new Error(FAILED);
    for (const file of files) {
      const target = join(path, file);
      const entry = await lstat(target);
      if (!entry.isFile() || entry.size === 0) throw new Error(FAILED);
      const db = new DatabaseSync(target, { readOnly: true });
      try {
        const rows = db.prepare('PRAGMA integrity_check').all();
        if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') throw new Error(FAILED);
      } finally {
        db.close();
      }
    }
    return bytes;
  }

  async function valid(path: string) {
    try {
      await verify(path);
      return true;
    } catch {
      return false;
    }
  }

  async function recover() {
    await root();
    if (!(await info(folder))) return;
    for (const name of (await readdir(folder)).toSorted()) {
      if (!/^\d{4}-\d{2}-\d{2}\.previous$/.test(name)) continue;
      const previous = join(folder, name);
      const published = join(folder, name.slice(0, 10));
      await directory(previous);
      if (await valid(published)) {
        await bytesOf(previous);
        await io.rm(previous, { recursive: true, force: true });
      } else if (await valid(previous)) {
        if (await info(published)) {
          // Validate the tree before deleting an incomplete publication.
          await bytesOf(published);
          await io.rm(published, { recursive: true, force: true });
        }
        await io.rename(previous, published);
      } else {
        // Keep both candidates when current coverage cannot certify either one.
        throw new Error(FAILED);
      }
    }
  }

  async function inspect(): Promise<BackupState> {
    if (off) return { status: 'off' };
    try {
      await recover();
      if (failed) return { status: 'failed', error: FAILED };
      const all = await dates();
      const newest = all.at(-1);
      if (!newest) return { status: 'never' };
      const path = join(folder, newest);
      const bytes = await verify(path);
      return { status: 'ok', at: (await lstat(path)).mtimeMs, date: newest, copies: all.length, bytes };
    } catch {
      return { status: 'failed', error: FAILED };
    }
  }

  /** When the newest copy that still verifies was made. */
  async function newestValid() {
    try {
      for (const name of (await dates()).toReversed()) {
        const path = join(folder, name);
        if (await valid(path)) return (await lstat(path)).mtimeMs;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  async function copy(): Promise<BackupState> {
    const date = localDate(now());
    const partial = join(folder, `${date}.partial`);
    const published = join(folder, date);
    const previous = join(folder, `${date}.previous`);
    const registered = new Map(modules);
    const files = expected(registered);
    let moved = false;
    let publishedNew = false;
    let verifiedNew = false;
    try {
      await recover();
      await mkdir(folder, { recursive: true, mode: 0o700 });
      if (await info(partial)) await bytesOf(partial);
      await io.rm(partial, { recursive: true, force: true });
      await mkdir(join(partial, 'modules'), { recursive: true, mode: 0o700 });
      if (core) await io.backup(core, join(partial, 'hub.db'));
      for (const [name, db] of registered) await io.backup(db, join(partial, 'modules', `${name}.db`));
      await verify(partial, files);
      if (await info(published)) {
        await bytesOf(published);
        await io.rename(published, previous);
        moved = true;
      }
      await io.rename(partial, published);
      publishedNew = true;
      await verify(published, files);
      verifiedNew = true;
      await io.rm(previous, { recursive: true, force: true });
      // Prune only after the replacement is verified and published.
      for (const old of planPrune(await dates(), retention)) {
        if (old === date) continue;
        await bytesOf(join(folder, old));
        await io.rm(join(folder, old), { recursive: true, force: true });
      }
      failed = false;
    } catch {
      failed = true;
      if (moved && !verifiedNew) {
        try {
          if (publishedNew) {
            await bytesOf(published);
            await io.rm(published, { recursive: true, force: true });
          }
          await io.rename(previous, published);
        } catch {
          return { status: 'failed', error: FAILED };
        }
      }
      // An unsafe scratch tree is retained rather than traversed during cleanup.
      try {
        await root();
        if (await info(partial)) {
          await bytesOf(partial);
          await io.rm(partial, { recursive: true, force: true });
        }
      } catch {
        return { status: 'failed', error: FAILED };
      }
      return { status: 'failed', error: FAILED };
    }
    return inspect();
  }

  function state() {
    return queue.add(inspect);
  }

  /** A request while a copy or eligibility check is going shares that operation. */
  function start(task: () => Promise<BackupState>) {
    if (off) return state();
    running ??= queue.add(task).finally(() => {
      running = undefined;
    });
    return running;
  }

  return {
    folder,
    add(this: void, name: string, db: DatabaseSync) {
      if (!/^[a-z][a-z\d-]{0,39}$/.test(name)) throw new Error('Invalid module name');
      modules.set(name, db);
    },
    sources(): BackupSource[] {
      const list: BackupSource[] = [];
      if (core) {
        list.push({
          relPath: 'hub.db',
          db: core,
          filePath: dbPath === ':memory:' ? null : dbPath,
        });
      }
      for (const name of Array.from(modules.keys()).toSorted()) {
        const db = modules.get(name);
        if (!db) continue;
        list.push({
          relPath: `modules/${name}.db`,
          db,
          filePath: dbPath === ':memory:' ? null : moduleDbPath(dbPath, name),
        });
      }
      return list;
    },
    state,
    lastGood: () => queue.add(newestValid),
    run: () => start(copy),
    /** Makes today's copy unless it verifies against the current registered database set. */
    async ensureToday() {
      await start(async () => {
        try {
          await recover();
          if (!failed && (await valid(join(folder, localDate(now()))))) return inspect();
          return copy();
        } catch {
          failed = true;
          return { status: 'failed', error: FAILED };
        }
      });
    },
    /** State validation and publication finish before source handles are closed. */
    async close() {
      await queue.onIdle();
    },
  };
}
export type Backup = ReturnType<typeof createBackup>;

/** The real timer: unref'd so it never keeps the process alive; returns what stops it. */
const hourly = (task: () => Promise<void>) => {
  const timer = setInterval(() => void task(), HOUR_MS);
  timer.unref();
  return () => clearInterval(timer);
};

/** A check now and then every hour. `started` settles with the first check; `schedule` is injected by tests. */
export function startDailyCheck(service: Pick<Backup, 'ensureToday'>, schedule = hourly) {
  const started = service.ensureToday();
  return { started, stop: schedule(() => service.ensureToday()) };
}

export function createBackupRouter(
  service: Backup,
  replica?: { state(): Promise<ReplicaState>; pull(): Promise<unknown> },
) {
  async function full(base: BackupState): Promise<BackupState> {
    const offsite = base.status === 'off' ? undefined : await readOffsite(service.folder);
    return { ...base, ...(offsite !== undefined && { offsite }), ...(replica && { replica: await replica.state() }) };
  }

  return router({
    state: agentOrLoopbackProcedure.query(async () => full(await service.state())),
    run: agentOrLoopbackProcedure
      .meta({
        label: 'Esegui backup',
        assistant: false,
        description: 'Copy Hub databases to the backup folder now',
        schedulable: true,
      })
      .output(z.custom<BackupState>())
      .mutation(async () => {
        const base = await service.run();
        await replica?.pull();
        // `state` may say how the last copy went; a run that made none did not work.
        if (base.status === 'off') throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Backup is off' });
        if (base.status === 'failed') throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: base.error });
        return full(base);
      }),
  });
}
