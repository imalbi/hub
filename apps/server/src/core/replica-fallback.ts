import { copyFile, lstat, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { backup } from 'node:sqlite';
import { Readable } from 'node:stream';
import { localDate, type BackupSource } from './backup.ts';
import { formatInboxTime, type Inbox } from './inbox.ts';
import { readNodeTokenFile } from './node-token-file.ts';
import {
  createReplicaArchiveStream,
  DEFAULT_MAX_ARCHIVE_BYTES,
  extractReplicaArchive,
  manifestDigest,
  manifestsMatch,
  replicaManifestSchema,
  verifyReplicaDatabases,
  type ReplicaFileEntry,
  type ReplicaManifest,
} from './replica-archive.ts';
import { fallbackFilePath, fallbackNoticeFilePath, type FallbackRuntime } from './replica-boot.ts';
import { mergeFallbackWrites, type MergeRules } from './replica-merge.ts';
import { sha256File, snapshotDatabaseSources } from './replica-primary.ts';
import { webBodyToAsyncIterable } from './replica-secondary.ts';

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

export const FALLBACK_RETURN_INTERVAL_MS = 10_000;

const SERVER_OFF_PREFIX = 'server-off:';

export function serverOffSummary(
  { since, replicaAt }: Pick<FallbackRuntime, 'since' | 'replicaAt'>,
  now: Date,
): string {
  const when = (at: number) => {
    const date = new Date(at);
    const time = formatInboxTime(date);
    if (localDate(date) === localDate(now)) return time;
    // "dell'8" and "dell'11": the number starts with a vowel.
    const article = [8, 11].includes(date.getDate()) ? "dell'" : 'del ';
    return `${time} ${article}${date.toLocaleDateString('it-IT', { day: 'numeric', month: 'long' })}`;
  };
  return `Dalle ${when(since)} Hub gira sul PC con la copia delle ${when(replicaAt)}. Controlla che il server sia acceso e collegato.`;
}

/**
 * Said by the PC standing in for the server. The Inbox keeps one item per episode and pushes it to the phone.
 * shortcut: a push that fails because the PC has no internet either is not retried; queue it if that ever happens.
 */
export function announceServerOff(inbox: Pick<Inbox, 'write'>, fallback: FallbackRuntime, now: Date): void {
  inbox.write({
    writer: 'system',
    title: 'Il server non risponde',
    summary: serverOffSummary(fallback, now),
    link: '/desk/system',
    dedupeKey: `${SERVER_OFF_PREFIX}${fallback.since}`,
  });
}

/** Run by the server at start: the PC's item came back with its data, and the server answering closes it. */
export function closeServerOff(inbox: Pick<Inbox, 'openKeys' | 'resolveByDedupeKey'>): void {
  for (const key of inbox.openKeys('system')) {
    if (key.startsWith(SERVER_OFF_PREFIX)) inbox.resolveByDedupeKey('system', key, 'Rientrato');
  }
}

async function writeAtomicJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temp, JSON.stringify(data), { mode: 0o600, flush: true });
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
  primaryAnswers = () => Promise.resolve(false),
  onRefused,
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
  /** True when the server is up and only the link is refused: then the PC stays, or it would split the data. */
  primaryAnswers?: () => Promise<boolean>;
  /** Told once per disconnection, on the first check that finds the server up. */
  onRefused?: () => void;
  onEnter: () => void;
  now?: () => Date;
  log?: Log;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let triggered = false;
  let inflight: Promise<void> | null = null;
  let connected = false;
  let refused = false;

  async function tryEnter(): Promise<void> {
    if (closed || triggered) return;
    if (await primaryAnswers()) {
      if (closed || connected) return;
      if (!refused) {
        refused = true;
        log.warn({ outcome: 'refused' }, 'Primary is up but the node link is down; staying out of fallback mode');
        onRefused?.();
      }
      arm();
      return;
    }
    if (connected) return;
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

  function notifyConnected(value: boolean) {
    if (closed || triggered) return;
    connected = value;
    if (connected) {
      refused = false;
      clearTimer();
      return;
    }
    if (!inflight) arm();
  }

  function arm() {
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

/**
 * Whether Hub itself answers at `url`. A request with no token gets Hub's own 403 there; a proxy error, another service
 * or a captive portal gives something else and counts as down.
 */
export async function primaryIsUp(url: string, fetchFn: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchFn(new URL('/node/backup/manifest', url), {
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    });
    await res.body?.cancel();
    return res.status === 403;
  } catch {
    return false;
  }
}

export type FallbackReturnOutcome = 'offline' | 'refused' | 'restored' | 'both-wrote' | 'failed';

async function manifestForDir(dir: string, template: ReplicaManifest, now: () => Date): Promise<ReplicaManifest> {
  const files: ReplicaFileEntry[] = [];
  for (const file of template.files) {
    const full = join(dir, file.name);
    const entry = await stat(full);
    files.push({
      name: file.name,
      sha256: await sha256File(full),
      bytes: entry.size,
      dataVersion: file.dataVersion,
    });
  }
  return { version: 1, generatedAt: now().getTime(), files };
}

async function copyManifestFiles(fromDir: string, toDir: string, manifest: ReplicaManifest): Promise<void> {
  for (const file of manifest.files) {
    const dest = join(toDir, file.name);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    await copyFile(join(fromDir, file.name), dest);
  }
}

export function createFallbackReturnWatcher({
  fallback,
  backupRoot,
  replicaDir,
  rules,
  sources,
  intervalMs = FALLBACK_RETURN_INTERVAL_MS,
  maxArchiveBytes = DEFAULT_MAX_ARCHIVE_BYTES,
  fetchFn = fetch,
  now = () => new Date(),
  log = silentLog,
  onRefused,
  onExit,
  backupOp,
}: {
  fallback: FallbackRuntime;
  backupRoot: string;
  replicaDir: string;
  rules: MergeRules;
  sources: () => BackupSource[];
  intervalMs?: number;
  maxArchiveBytes?: number;
  fetchFn?: typeof fetch;
  now?: () => Date;
  log?: Log;
  /** Told once, when the server first refuses this node's token: the PC cannot go back until it is paired again. */
  onRefused?: () => void;
  onExit: () => void;
  backupOp?: typeof backup;
}) {
  let closed = false;
  let finished = false;
  let refused = false;
  let running: Promise<FallbackReturnOutcome> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function pushArchive(
    dir: string,
    manifest: ReplicaManifest,
    mergeBase: string,
    headers: Record<string, string>,
  ): Promise<{ ok: true; bytes: number } | { ok: false; status?: number }> {
    const archiveStream = createReplicaArchiveStream(manifest, dir);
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
        'x-hub-merge-base': mergeBase,
      },
      body,
    });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, bytes: body.byteLength };
  }

  async function writeParkedCopy(
    write: (partialDir: string) => Promise<ReplicaManifest>,
  ): Promise<{ date: string; backupFolder: string; finalDir: string }> {
    const date = localDate(now());
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    const backupFolder = await chooseFallbackBackupName(backupRoot, date);
    const partialDir = join(backupRoot, `${backupFolder}.partial`);
    const finalDir = join(backupRoot, backupFolder);
    try {
      await rm(partialDir, { recursive: true, force: true }).catch(() => undefined);
      await mkdir(partialDir, { recursive: true, mode: 0o700 });
      const manifest = await write(partialDir);
      await verifyReplicaDatabases(partialDir, manifest);
      await rename(partialDir, finalDir);
      return { date, backupFolder, finalDir };
    } catch (error) {
      await rm(partialDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async function finishBothWrote(
    write: (partialDir: string) => Promise<ReplicaManifest>,
    clashes?: readonly { file: string; table: string | null; reason: string }[],
  ): Promise<FallbackReturnOutcome> {
    try {
      const { date, backupFolder } = await writeParkedCopy(write);
      await writeAtomicJson(fallbackNoticeFilePath(fallback.normalDbPath), {
        version: 1,
        backupDate: date,
        backupFolder,
        at: now().getTime(),
      });
      await rm(fallbackFilePath(fallback.normalDbPath), { force: true });
      finished = true;
      log.warn(
        { outcome: 'both-wrote', backupFolder, ...(clashes ? { clashes } : {}) },
        'Primary changed during fallback; preserved fallback copy',
      );
      onExit();
      return 'both-wrote';
    } catch (error) {
      log.error({ outcome: 'failed', err: error }, 'Failed to preserve divergent fallback copy');
      return 'failed';
    }
  }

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
      if (res.status === 401 || res.status === 403) {
        if (!refused) {
          refused = true;
          log.error({ outcome: 'refused', status: res.status }, 'Primary refuses the node token; pair this node again');
          onRefused?.();
        }
        return 'refused';
      }
      if (!res.ok) return 'offline';
      refused = false;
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
        const pushed = await pushArchive(snapDir, manifest, manifestDigest(remoteManifest), headers);
        if (!pushed.ok) {
          log.warn({ outcome: 'failed', status: pushed.status }, 'Primary refused fallback restore push');
          return 'failed';
        }
        await rm(fallbackFilePath(fallback.normalDbPath), { force: true });
        finished = true;
        log.info({ outcome: 'restored', bytes: pushed.bytes }, 'Primary accepted fallback restore; returning');
        onExit();
        return 'restored';
      } catch (error) {
        log.warn({ outcome: 'failed', err: error }, 'Failed to push fallback restore to primary');
        return 'failed';
      } finally {
        await rm(snapDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    const snapshotPc = async (partialDir: string) =>
      (await snapshotDatabaseSources({ list, destDir: partialDir, now, backupOp })).manifest;

    try {
      await verifyReplicaDatabases(replicaDir, fallback.manifest);
    } catch {
      return finishBothWrote(snapshotPc);
    }

    const workDir = await mkdtemp(join(tmpdir(), 'hub-fallback-merge-'));
    let parkedDir: string | undefined;
    try {
      const serverDir = join(workDir, 'server');
      const pcDir = join(workDir, 'pc');
      await mkdir(serverDir, { recursive: true, mode: 0o700 });
      await mkdir(pcDir, { recursive: true, mode: 0o700 });

      const archiveRes = await fetchFn(new URL('/node/backup/latest', fallback.returnToUrl), { headers });
      if (!archiveRes.ok || !archiveRes.body) {
        log.warn({ outcome: 'failed', status: archiveRes.status }, 'Failed to download primary archive for merge');
        return 'failed';
      }
      const { manifest: serverManifest } = await extractReplicaArchive(
        Readable.from(webBodyToAsyncIterable(archiveRes.body)),
        serverDir,
        { maxBytes: maxArchiveBytes },
      );
      await verifyReplicaDatabases(serverDir, serverManifest);

      const { manifest: pcManifest } = await snapshotDatabaseSources({ list, destDir: pcDir, now, backupOp });
      const merged = mergeFallbackWrites({ baseDir: replicaDir, pcDir, serverDir, rules });
      if (!merged.ok) {
        // Awaited: the finally below removes workDir, which the parked copy is read from.
        return await finishBothWrote(async (partialDir) => {
          await copyManifestFiles(pcDir, partialDir, pcManifest);
          return pcManifest;
        }, merged.clashes);
      }

      const parked = await writeParkedCopy(async (partialDir) => {
        await copyManifestFiles(pcDir, partialDir, pcManifest);
        return pcManifest;
      });
      parkedDir = parked.finalDir;

      const mergedManifest = await manifestForDir(serverDir, serverManifest, now);
      const pushed = await pushArchive(serverDir, mergedManifest, manifestDigest(serverManifest), headers);
      if (!pushed.ok) {
        await rm(parkedDir, { recursive: true, force: true }).catch(() => undefined);
        parkedDir = undefined;
        log.warn({ outcome: 'failed', status: pushed.status }, 'Primary refused merged fallback restore push');
        return 'failed';
      }

      await rm(fallbackFilePath(fallback.normalDbPath), { force: true });
      finished = true;
      log.info(
        { outcome: 'restored', rows: merged.rows, bytes: pushed.bytes, backupFolder: parked.backupFolder },
        'Primary accepted merged fallback restore; returning',
      );
      onExit();
      return 'restored';
    } catch (error) {
      if (parkedDir) {
        await rm(parkedDir, { recursive: true, force: true }).catch(() => undefined);
      }
      log.warn({ outcome: 'failed', err: error }, 'Failed to merge fallback writes onto primary');
      return 'failed';
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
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
