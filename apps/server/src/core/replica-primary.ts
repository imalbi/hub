import { createHash } from 'node:crypto';
import { createReadStream, renameSync, statSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import type { BackupSource } from './backup.ts';
import {
  createReplicaArchiveStream,
  DEFAULT_MAX_ARCHIVE_BYTES,
  extractReplicaArchive,
  manifestDigest,
  verifyReplicaDatabases,
  type ReplicaFileEntry,
  type ReplicaManifest,
} from './replica-archive.ts';
import { restorePendingDirPath, restorePendingPartialDirPath } from './replica-boot.ts';

type Log = {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
};

const silentLog: Log = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

type CachedSnapshot = {
  signal: string;
  dir: string;
  manifest: ReplicaManifest;
  refs: number;
};

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(path);
  for await (const chunk of stream) {
    hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return hash.digest('hex');
}

function readPragmaInt(db: DatabaseSync, sql: string, column: string): number {
  const row = db.prepare(sql).get();
  if (!row || !(column in row)) return 0;
  const val = row[column];
  return typeof val === 'number' ? val : typeof val === 'bigint' ? Number(val) : 0;
}

async function verifySnapshotFile(path: string): Promise<number> {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.size === 0) {
    throw new Error('Replica snapshot file missing or empty');
  }
  const handle = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = handle.prepare('PRAGMA integrity_check').all();
    if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') {
      throw new Error('Replica snapshot integrity check failed');
    }
  } finally {
    handle.close();
  }
  return entry.size;
}

export class StageRestoreError extends Error {
  readonly status: 400 | 409 | 413;

  constructor(status: 400 | 409 | 413, message: string) {
    super(message);
    this.status = status;
  }
}

export async function snapshotDatabaseSources({
  list,
  destDir,
  dataVersions,
  now = () => new Date(),
  backupOp = backup,
}: {
  list: readonly BackupSource[];
  destDir: string;
  dataVersions?: ReadonlyMap<string, number>;
  now?: () => Date;
  backupOp?: typeof backup;
}): Promise<{ manifest: ReplicaManifest; totalBytes: number }> {
  const files: ReplicaFileEntry[] = [];
  let totalBytes = 0;
  for (const source of list) {
    const destPath = join(destDir, source.relPath);
    await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
    await backupOp(source.db, destPath);
    const bytes = await verifySnapshotFile(destPath);
    const sha256 = await sha256File(destPath);
    totalBytes += bytes;
    const version =
      dataVersions?.get(source.relPath) ?? readPragmaInt(source.db, 'PRAGMA data_version', 'data_version');
    files.push({
      name: source.relPath,
      sha256,
      bytes,
      dataVersion: version,
    });
  }

  return {
    manifest: {
      version: 1,
      generatedAt: now().getTime(),
      files,
    },
    totalBytes,
  };
}

function statToken(path: string): string {
  try {
    const entry = statSync(path, { bigint: true });
    return `${entry.size}:${entry.mtimeNs}`;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 'missing';
    throw error;
  }
}

/** Synchronous so a restore can compare and promote with no write in between. */
function computeSignal(list: readonly BackupSource[]): { signal: string; dataVersions: Map<string, number> } {
  const parts: string[] = [];
  const dataVersions = new Map<string, number>();
  for (const source of list) {
    const dataVersion = readPragmaInt(source.db, 'PRAGMA data_version', 'data_version');
    const schemaVersion = readPragmaInt(source.db, 'PRAGMA schema_version', 'schema_version');
    const totalChanges = readPragmaInt(source.db, 'SELECT total_changes() AS c', 'c');
    dataVersions.set(source.relPath, dataVersion);
    const files =
      source.filePath === null ? 'mem' : `${statToken(source.filePath)}:${statToken(`${source.filePath}-wal`)}`;
    parts.push(`${source.relPath}=${dataVersion}:${schemaVersion}:${totalChanges}:${files}`);
  }
  return { signal: parts.join('|'), dataVersions };
}

export function createReplicaPrimary({
  dbPath,
  sources,
  cacheDir,
  now = () => new Date(),
  log = silentLog,
  backupOp = backup,
  maxRestoreBytes = DEFAULT_MAX_ARCHIVE_BYTES,
}: {
  dbPath: string;
  sources: () => BackupSource[];
  cacheDir?: string;
  now?: () => Date;
  log?: Log;
  backupOp?: typeof backup;
  maxRestoreBytes?: number;
}) {
  let effectiveCacheDir: string | undefined = cacheDir
    ? resolve(cacheDir)
    : dbPath === ':memory:'
      ? undefined
      : join(dirname(dbPath), '.replica-snapshot');
  let cleanedCacheRoot = false;
  let cached: CachedSnapshot | null = null;
  let pending: Promise<CachedSnapshot> | null = null;
  let staging: Promise<{ files: number; bytes: number; manifest: ReplicaManifest }> | null = null;
  let closed = false;
  let seq = 0;

  async function ensureCacheRoot(): Promise<string> {
    if (!effectiveCacheDir) {
      effectiveCacheDir = await mkdtemp(join(tmpdir(), 'hub-replica-snap-'));
      cleanedCacheRoot = true;
      return effectiveCacheDir;
    }
    await mkdir(effectiveCacheDir, { recursive: true, mode: 0o700 });
    if (!cleanedCacheRoot) {
      cleanedCacheRoot = true;
      for (const name of await readdir(effectiveCacheDir)) {
        if (!name.startsWith('snap-')) continue;
        const full = join(effectiveCacheDir, name);
        if (cached?.dir === full) continue;
        await rm(full, { recursive: true, force: true });
      }
    }
    return effectiveCacheDir;
  }

  async function cleanupSnapshotDir(dir: string) {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of superseded snapshot directories.
    }
  }

  async function buildSnapshot(): Promise<CachedSnapshot> {
    if (closed) throw new Error('Replica primary service is closed');
    const list = sources();
    if (list.length === 0) throw new Error('No database sources registered');

    const { signal, dataVersions } = computeSignal(list);
    if (cached && cached.signal === signal) {
      return cached;
    }

    const startedAt = now().getTime();
    const rootDir = await ensureCacheRoot();
    const snapDir = join(rootDir, `snap-${++seq}`);
    await mkdir(snapDir, { recursive: true, mode: 0o700 });
    try {
      const { manifest, totalBytes } = await snapshotDatabaseSources({
        list,
        destDir: snapDir,
        dataVersions,
        now,
        backupOp,
      });
      const previous = cached;
      const next: CachedSnapshot = { signal, dir: snapDir, manifest, refs: 0 };
      cached = next;
      if (previous && previous.refs === 0) {
        void cleanupSnapshotDir(previous.dir);
      }
      log.info(
        {
          outcome: 'rebuilt',
          files: manifest.files.length,
          bytes: totalBytes,
          durationMs: now().getTime() - startedAt,
        },
        'Primary replica snapshot built',
      );
      return next;
    } catch (error) {
      await cleanupSnapshotDir(snapDir);
      throw error;
    }
  }

  function ensureSnapshot(): Promise<CachedSnapshot> {
    if (closed) return Promise.reject(new Error('Replica primary service is closed'));
    if (!pending) {
      pending = buildSnapshot().finally(() => {
        pending = null;
      });
    }
    return pending;
  }

  async function getManifest(): Promise<ReplicaManifest> {
    const snap = await ensureSnapshot();
    return snap.manifest;
  }

  async function openArchive(): Promise<{ manifest: ReplicaManifest; stream: Readable }> {
    const snap = await ensureSnapshot();
    snap.refs += 1;
    const stream = createReplicaArchiveStream(snap.manifest, snap.dir, () => {
      snap.refs -= 1;
      if (snap.refs === 0 && (closed || snap !== cached)) {
        void cleanupSnapshotDir(snap.dir).then(() => {
          if (closed && effectiveCacheDir) {
            return rm(effectiveCacheDir, { recursive: true, force: true }).catch(() => undefined);
          }
          return undefined;
        });
      }
    });
    return { manifest: snap.manifest, stream };
  }

  async function stageRestore(
    input: Readable | AsyncIterable<Uint8Array>,
    options: { maxBytes?: number; mergeBase?: string } = {},
  ): Promise<{ files: number; bytes: number; manifest: ReplicaManifest }> {
    if (closed) throw new Error('Replica primary service is closed');
    if (dbPath === ':memory:') {
      throw new StageRestoreError(400, 'Cannot restore into in-memory database');
    }
    if (staging) {
      throw new StageRestoreError(409, 'Restore already in progress');
    }

    const limit = options.maxBytes ?? maxRestoreBytes;
    const startedAt = now().getTime();
    const pendingDir = restorePendingDirPath(dbPath);
    const partialDir = restorePendingPartialDirPath(dbPath);

    const runStage = async () => {
      const existingPending = await lstat(pendingDir).catch((err) => {
        if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return undefined;
        throw err;
      });
      if (existingPending) {
        throw new StageRestoreError(409, 'Restore already pending restart');
      }

      const existingPartial = await lstat(partialDir).catch((err) => {
        if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return undefined;
        throw err;
      });
      if (existingPartial) {
        if (existingPartial.isSymbolicLink()) {
          throw new StageRestoreError(400, 'Unsafe restore partial path');
        }
        await rm(partialDir, { recursive: true, force: true });
      }

      await mkdir(partialDir, { recursive: true, mode: 0o700 });
      try {
        const stream = input instanceof Readable ? input : Readable.from(input);
        const { manifest, totalBytes } = await extractReplicaArchive(stream, partialDir, { maxBytes: limit });
        await verifyReplicaDatabases(partialDir, manifest);
        await writeFile(join(partialDir, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
        if (options.mergeBase !== undefined) {
          const current = await ensureSnapshot();
          if (manifestDigest(current.manifest) !== options.mergeBase) {
            throw new StageRestoreError(409, 'Primary data changed since merge base');
          }
          // Close the window between the snapshot check and promotion with no await before renameSync.
          if (computeSignal(sources()).signal !== current.signal) {
            throw new StageRestoreError(409, 'Primary data changed during restore check');
          }
          renameSync(partialDir, pendingDir);
        } else {
          await rename(partialDir, pendingDir);
        }
        const durationMs = Math.max(0, now().getTime() - startedAt);
        log.info(
          { outcome: 'staged', files: manifest.files.length, bytes: totalBytes, durationMs },
          'Replica restore staged',
        );
        return { files: manifest.files.length, bytes: totalBytes, manifest };
      } catch (error) {
        await rm(partialDir, { recursive: true, force: true }).catch(() => undefined);
        const durationMs = Math.max(0, now().getTime() - startedAt);
        log.warn({ outcome: 'failed', durationMs }, 'Replica restore staging failed');
        if (error instanceof StageRestoreError) throw error;
        const message = error instanceof Error ? error.message : 'Invalid restore archive';
        if (message.includes('exceeds maximum decompressed size') || message.includes('size limit')) {
          throw new StageRestoreError(413, message);
        }
        throw new StageRestoreError(400, message);
      }
    };

    staging = runStage().finally(() => {
      staging = null;
    });
    return staging;
  }

  async function close(): Promise<void> {
    closed = true;
    if (pending) {
      await pending.catch(() => undefined);
    }
    if (staging) {
      await staging.catch(() => undefined);
    }
    if (effectiveCacheDir && (!cached || cached.refs === 0)) {
      await rm(effectiveCacheDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return { getManifest, openArchive, stageRestore, close };
}

export type ReplicaPrimary = ReturnType<typeof createReplicaPrimary>;
