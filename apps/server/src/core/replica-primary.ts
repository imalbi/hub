import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import type { BackupSource } from './backup.ts';
import { createReplicaArchiveStream, type ReplicaFileEntry, type ReplicaManifest } from './replica-archive.ts';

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

async function statToken(path: string): Promise<string> {
  try {
    const entry = await stat(path, { bigint: true });
    return `${entry.size}:${entry.mtimeNs}`;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 'missing';
    throw error;
  }
}

async function sha256File(path: string): Promise<string> {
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

export function createReplicaPrimary({
  dbPath,
  sources,
  cacheDir,
  now = () => new Date(),
  log = silentLog,
  backupOp = backup,
}: {
  dbPath: string;
  sources: () => BackupSource[];
  cacheDir?: string;
  now?: () => Date;
  log?: Log;
  backupOp?: typeof backup;
}) {
  let effectiveCacheDir: string | undefined = cacheDir
    ? resolve(cacheDir)
    : dbPath === ':memory:'
      ? undefined
      : join(dirname(dbPath), '.replica-snapshot');
  let cleanedCacheRoot = false;
  let cached: CachedSnapshot | null = null;
  let pending: Promise<CachedSnapshot> | null = null;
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

  async function computeSignal(list: readonly BackupSource[]): Promise<{
    signal: string;
    dataVersions: Map<string, number>;
  }> {
    const parts: string[] = [];
    const dataVersions = new Map<string, number>();
    for (const source of list) {
      const dataVersion = readPragmaInt(source.db, 'PRAGMA data_version', 'data_version');
      const schemaVersion = readPragmaInt(source.db, 'PRAGMA schema_version', 'schema_version');
      const totalChanges = readPragmaInt(source.db, 'SELECT total_changes() AS c', 'c');
      dataVersions.set(source.relPath, dataVersion);
      if (source.filePath !== null) {
        const [mainSig, walSig] = await Promise.all([statToken(source.filePath), statToken(`${source.filePath}-wal`)]);
        parts.push(`${source.relPath}=${dataVersion}:${schemaVersion}:${totalChanges}:${mainSig}:${walSig}`);
      } else {
        parts.push(`${source.relPath}=${dataVersion}:${schemaVersion}:${totalChanges}:mem`);
      }
    }
    return { signal: parts.join('|'), dataVersions };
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

    const { signal, dataVersions } = await computeSignal(list);
    if (cached && cached.signal === signal) {
      return cached;
    }

    const startedAt = now().getTime();
    const rootDir = await ensureCacheRoot();
    const snapDir = join(rootDir, `snap-${++seq}`);
    await mkdir(snapDir, { recursive: true, mode: 0o700 });
    try {
      const files: ReplicaFileEntry[] = [];
      let totalBytes = 0;
      for (const source of list) {
        const destPath = join(snapDir, source.relPath);
        await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
        await backupOp(source.db, destPath);
        const bytes = await verifySnapshotFile(destPath);
        const sha256 = await sha256File(destPath);
        totalBytes += bytes;
        files.push({
          name: source.relPath,
          sha256,
          bytes,
          dataVersion: dataVersions.get(source.relPath) ?? 0,
        });
      }

      const manifest: ReplicaManifest = {
        version: 1,
        generatedAt: now().getTime(),
        files,
      };
      const previous = cached;
      const next: CachedSnapshot = { signal, dir: snapDir, manifest, refs: 0 };
      cached = next;
      if (previous && previous.refs === 0) {
        void cleanupSnapshotDir(previous.dir);
      }
      log.info(
        { outcome: 'rebuilt', files: files.length, bytes: totalBytes, durationMs: now().getTime() - startedAt },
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

  async function close(): Promise<void> {
    closed = true;
    if (pending) {
      await pending.catch(() => undefined);
    }
    if (effectiveCacheDir && (!cached || cached.refs === 0)) {
      await rm(effectiveCacheDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return { getManifest, openArchive, close };
}

export type ReplicaPrimary = ReturnType<typeof createReplicaPrimary>;
