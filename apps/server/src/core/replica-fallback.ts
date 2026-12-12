import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { backup } from 'node:sqlite';
import { localDate, type BackupSource } from './backup.ts';
import { readNodeTokenFile } from './node-token-file.ts';
import {
  createReplicaArchiveStream,
  manifestsMatch,
  replicaManifestSchema,
  verifyReplicaDatabases,
  type ReplicaManifest,
} from './replica-archive.ts';
import { fallbackFilePath, fallbackNoticeFilePath, type FallbackRuntime } from './replica-boot.ts';
import { snapshotDatabaseSources } from './replica-primary.ts';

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

export const FALLBACK_RETURN_INTERVAL_MS = 60_000;

async function writeAtomicJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temp, JSON.stringify(data), { mode: 0o600 });
  await rename(temp, path);
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function chooseFallbackBackupName(backupRoot: string, date: string): Promise<string> {
  const first = `${date}-fallback`;
  if (!(await exists(join(backupRoot, first)))) return first;
  for (let i = 2; i <= 99; i += 1) {
    const candidate = `${date}-fallback-${i}`;
    if (!(await exists(join(backupRoot, candidate)))) return candidate;
  }
  return `${date}-fallback-${Date.now()}`;
}

export function createFallbackEnterWatcher({
  dbPath,
  afterMs,
  latestReplica,
  onEnter,
  now = () => new Date(),
  log = silentLog,
}: {
  dbPath: string;
  afterMs: number;
  latestReplica: () => Promise<{
    folderName: string;
    at: number;
    checkedAt?: number;
    manifest: ReplicaManifest;
  } | null>;
  onEnter: () => void;
  now?: () => Date;
  log?: Log;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let triggered = false;
  let inflight: Promise<void> | null = null;

  async function tryEnter(): Promise<void> {
    if (closed || triggered) return;
    const latest = await latestReplica();
    if (!latest || closed || triggered) return;
    await writeAtomicJson(fallbackFilePath(dbPath), {
      version: 1,
      since: now().getTime(),
      replicaFolder: latest.folderName,
      // The banner shows when the copy was last confirmed equal to the server, not when its data last changed.
      replicaAt: latest.checkedAt ?? latest.at,
      manifest: latest.manifest,
    });
    triggered = true;
    log.warn({ outcome: 'enter', replicaAt: latest.checkedAt ?? latest.at }, 'Primary offline; entering fallback mode');
    onEnter();
  }

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function notifyConnected(connected: boolean) {
    if (closed || triggered) return;
    if (connected) {
      clearTimer();
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      inflight = tryEnter()
        .catch((error) => {
          log.error({ err: error }, 'Failed to enter fallback mode');
        })
        .finally(() => {
          inflight = null;
        });
    }, afterMs);
    timer.unref();
  }

  async function close(): Promise<void> {
    closed = true;
    clearTimer();
    if (inflight) {
      await inflight.catch(() => undefined);
    }
  }

  return { notifyConnected, close };
}

export type FallbackReturnOutcome = 'offline' | 'restored' | 'both-wrote' | 'failed';

export function createFallbackReturnWatcher({
  fallback,
  backupRoot,
  sources,
  intervalMs = FALLBACK_RETURN_INTERVAL_MS,
  fetchFn = fetch,
  now = () => new Date(),
  log = silentLog,
  onExit,
  backupOp,
}: {
  fallback: FallbackRuntime;
  backupRoot: string;
  sources: () => BackupSource[];
  intervalMs?: number;
  fetchFn?: typeof fetch;
  now?: () => Date;
  log?: Log;
  onExit: () => void;
  backupOp?: typeof backup;
}) {
  let closed = false;
  let finished = false;
  let running: Promise<FallbackReturnOutcome> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function runCheck(): Promise<FallbackReturnOutcome> {
    if (closed || finished) return 'offline';
    const tokenRead = await readNodeTokenFile(fallback.tokenPath);
    if (!tokenRead.ok) {
      log.warn({ outcome: 'failed' }, tokenRead.message);
      return 'failed';
    }
    const headers = { Authorization: `Bearer ${tokenRead.token}` };

    let remoteManifest: ReplicaManifest;
    try {
      const res = await fetchFn(new URL('/node/backup/manifest', fallback.returnToUrl), { headers });
      if (!res.ok) return 'offline';
      const raw: unknown = await res.json();
      const parsed = replicaManifestSchema.safeParse(raw);
      if (!parsed.success) {
        log.warn({ outcome: 'failed' }, 'Invalid primary manifest during fallback check');
        return 'failed';
      }
      remoteManifest = parsed.data;
    } catch {
      return 'offline';
    }

    if (closed || finished) return 'offline';
    const list = sources();
    if (list.length === 0) {
      log.warn({ outcome: 'failed' }, 'No fallback databases available');
      return 'failed';
    }

    if (manifestsMatch(remoteManifest, fallback.manifest)) {
      const snapDir = await mkdtemp(join(tmpdir(), 'hub-fallback-push-'));
      try {
        const { manifest } = await snapshotDatabaseSources({ list, destDir: snapDir, now, backupOp });
        const archiveStream = createReplicaArchiveStream(manifest, snapDir);
        const chunks: Uint8Array[] = [];
        for await (const chunk of archiveStream) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const total = chunks.reduce((sum, item) => sum + item.byteLength, 0);
        const body = new Uint8Array(total);
        let offset = 0;
        for (const item of chunks) {
          body.set(item, offset);
          offset += item.byteLength;
        }

        const res = await fetchFn(new URL('/node/backup/restore', fallback.returnToUrl), {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/octet-stream',
          },
          body,
        });
        if (!res.ok) {
          log.warn({ outcome: 'failed', status: res.status }, 'Primary refused fallback restore push');
          return 'failed';
        }
        await rm(fallbackFilePath(fallback.normalDbPath), { force: true });
        finished = true;
        log.info({ outcome: 'restored', bytes: body.byteLength }, 'Primary accepted fallback restore; returning');
        onExit();
        return 'restored';
      } catch (error) {
        log.warn({ outcome: 'failed', err: error }, 'Failed to push fallback restore to primary');
        return 'failed';
      } finally {
        await rm(snapDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    const date = localDate(now());
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    const backupFolder = await chooseFallbackBackupName(backupRoot, date);
    const partialDir = join(backupRoot, `${backupFolder}.partial`);
    const finalDir = join(backupRoot, backupFolder);
    try {
      await rm(partialDir, { recursive: true, force: true }).catch(() => undefined);
      await mkdir(partialDir, { recursive: true, mode: 0o700 });
      const { manifest } = await snapshotDatabaseSources({ list, destDir: partialDir, now, backupOp });
      await verifyReplicaDatabases(partialDir, manifest);
      await rename(partialDir, finalDir);

      await writeAtomicJson(fallbackNoticeFilePath(fallback.normalDbPath), {
        version: 1,
        backupDate: date,
        backupFolder,
        at: now().getTime(),
      });
      await rm(fallbackFilePath(fallback.normalDbPath), { force: true });
      finished = true;
      log.warn({ outcome: 'both-wrote', backupFolder }, 'Primary changed during fallback; preserved fallback copy');
      onExit();
      return 'both-wrote';
    } catch (error) {
      await rm(partialDir, { recursive: true, force: true }).catch(() => undefined);
      log.error({ outcome: 'failed', err: error }, 'Failed to preserve divergent fallback copy');
      return 'failed';
    }
  }

  function checkNow(): Promise<FallbackReturnOutcome> {
    running ??= runCheck().finally(() => {
      running = null;
    });
    return running;
  }

  function start(): void {
    if (closed || timer) return;
    timer = setInterval(() => {
      void checkNow();
    }, intervalMs);
    timer.unref();
  }

  async function close(): Promise<void> {
    closed = true;
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    if (running) {
      await running.catch(() => undefined);
    }
  }

  return { checkNow, start, close };
}
