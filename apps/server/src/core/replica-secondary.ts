import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import PQueue from 'p-queue';
import { readNodeTokenFile } from './node-token-file.ts';
import {
  extractReplicaArchive,
  manifestsMatch,
  replicaManifestSchema,
  TIMESTAMP_FOLDER,
  verifyReplicaDatabases,
  type ReplicaManifest,
  type ReplicaState,
} from './replica-archive.ts';
import { OFFSITE_HEADER, readOffsite } from './offsite.ts';
import { serverPrivacySchema, type ServerPrivacy } from './server-privacy.ts';

export const REPLICA_KEEP = 3;
export const REPLICA_INTERVAL_MS = 3_600_000;

const PARTIAL_SUFFIX = '.partial';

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

export type ReplicaPullOutcome = 'pulled' | 'unchanged' | 'offline' | 'failed';
export type ReplicaPullResult = {
  outcome: ReplicaPullOutcome;
  bytes?: number;
  at: number | null;
};

export function formatReplicaTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(n).padStart(3, '0');
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}${pad3(d.getUTCMilliseconds())}Z`;
}

export function parseReplicaTimestamp(name: string): number | null {
  const match = TIMESTAMP_FOLDER.exec(name);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = Number(match[7]);
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second ||
    check.getUTCMilliseconds() !== ms
  ) {
    return null;
  }
  return utc;
}

export async function* webBodyToAsyncIterable(body: NonNullable<Response['body']>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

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
  if ((!entry && !missing) || (entry && !entry.isDirectory())) {
    throw new Error('Unsafe replica directory path');
  }
  return entry;
}

async function assertNoSymlinkTree(path: string) {
  await directory(path);
  for (const name of await readdir(path)) {
    const full = join(path, name);
    const entry = await lstat(full);
    if (entry.isDirectory()) await assertNoSymlinkTree(full);
    else if (!entry.isFile()) throw new Error('Unsafe entry inside replica directory');
  }
}

export function createReplicaSecondary({
  backupRoot,
  primaryUrl,
  tokenPath,
  readToken,
  isLinkUp,
  fetch: fetchFn = fetch,
  now = () => new Date(),
  log = silentLog,
  keep = REPLICA_KEEP,
  onPrivacy,
  maxArchiveBytes,
}: {
  backupRoot: string;
  primaryUrl: string;
  tokenPath: string;
  readToken?: () => Promise<{ ok: true; token: string } | { ok: false }>;
  isLinkUp?: () => boolean;
  fetch?: typeof fetch;
  now?: () => Date;
  log?: Log;
  keep?: number;
  onPrivacy?: (privacy: ServerPrivacy) => Promise<void>;
  maxArchiveBytes?: number;
}) {
  const replicasDir = join(resolve(backupRoot), 'replicas', 'primary');
  const queue = new PQueue({ concurrency: 1 });
  let running: Promise<ReplicaPullResult> | undefined;
  // In memory on purpose: a restart pulls again as soon as the link is up, and until then `at` is the honest answer.
  let checkedMs: number | null = null;

  async function ensureSafeAncestors() {
    const ancestors = [replicasDir];
    while (dirname(ancestors[0]) !== ancestors[0]) ancestors.unshift(dirname(ancestors[0]));
    for (const path of ancestors) await directory(path, true);
  }

  async function listValidDirs(): Promise<{ name: string; at: number; manifest: ReplicaManifest }[]> {
    await ensureSafeAncestors();
    if (!(await info(replicasDir))) return [];
    const entries: { name: string; at: number; manifest: ReplicaManifest }[] = [];
    for (const name of (await readdir(replicasDir)).toSorted()) {
      const at = parseReplicaTimestamp(name);
      if (at === null) continue;
      const dir = join(replicasDir, name);
      const dirInfo = await info(dir);
      if (!dirInfo || !dirInfo.isDirectory()) continue;
      const manifestPath = join(dir, 'manifest.json');
      const manifestInfo = await info(manifestPath);
      if (!manifestInfo || !manifestInfo.isFile()) continue;
      try {
        const raw: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
        const manifest = replicaManifestSchema.parse(raw);
        let filesPresent = true;
        for (const file of manifest.files) {
          const fInfo = await info(join(dir, file.name));
          if (!fInfo || !fInfo.isFile() || fInfo.size === 0) {
            filesPresent = false;
            break;
          }
        }
        if (filesPresent) entries.push({ name, at, manifest });
      } catch {
        // Ignore corrupt or incomplete replica directory.
      }
    }
    return entries;
  }

  async function readState(): Promise<ReplicaState> {
    try {
      const valid = await listValidDirs();
      const newest = valid.at(-1);
      return {
        at: newest?.at ?? null,
        copies: valid.length,
        checkedAt: newest ? Math.max(newest.at, checkedMs ?? 0) : null,
      };
    } catch {
      return { at: null, copies: 0, checkedAt: null };
    }
  }

  async function cleanPartials() {
    if (!(await info(replicasDir))) return;
    for (const name of await readdir(replicasDir)) {
      if (!name.endsWith(PARTIAL_SUFFIX)) continue;
      const full = join(replicasDir, name);
      await assertNoSymlinkTree(full);
      await rm(full, { recursive: true, force: true });
    }
  }

  /** Before the copy and apart from it: a change of the closed modules alone leaves every database equal. */
  async function pullPrivacy(headers: Record<string, string>) {
    if (!onPrivacy) return;
    try {
      const res = await fetchFn(new URL('/node/backup/privacy', primaryUrl), { headers });
      if (!res.ok) throw new Error('Privacy request failed');
      await onPrivacy(serverPrivacySchema.parse(await res.json()));
    } catch {
      log.warn({ outcome: 'failed' }, 'Closed modules of the server not read; the last known ones stay');
    }
  }

  async function doPull(): Promise<ReplicaPullResult> {
    const startedAt = now().getTime();
    let latest: { name: string; at: number; manifest: ReplicaManifest } | undefined;
    try {
      const existing = await listValidDirs();
      latest = existing.at(-1);
    } catch {
      log.warn(
        { outcome: 'failed', durationMs: Math.max(0, now().getTime() - startedAt) },
        'Primary replica pull failed',
      );
      return { outcome: 'failed', at: null };
    }

    if (isLinkUp && !isLinkUp()) {
      log.info(
        { outcome: 'offline', durationMs: Math.max(0, now().getTime() - startedAt) },
        'Primary replica pull skipped',
      );
      return { outcome: 'offline', at: latest?.at ?? null };
    }

    const tokenResult = readToken ? await readToken() : await readNodeTokenFile(tokenPath);
    if (!tokenResult.ok) {
      log.warn(
        { outcome: 'failed', durationMs: Math.max(0, now().getTime() - startedAt) },
        'Primary replica pull failed',
      );
      return { outcome: 'failed', at: latest?.at ?? null };
    }

    const headers = { Authorization: `Bearer ${tokenResult.token}` };
    let partialDir: string | null = null;
    await pullPrivacy(headers);
    try {
      const offsite = await readOffsite(backupRoot);
      const manifestRes = await fetchFn(new URL('/node/backup/manifest', primaryUrl), {
        headers: { ...headers, ...(offsite !== null && { [OFFSITE_HEADER]: String(offsite) }) },
      });
      if (!manifestRes.ok) throw new Error('Manifest request failed');
      const remoteManifest = replicaManifestSchema.parse(await manifestRes.json());

      if (latest && manifestsMatch(remoteManifest, latest.manifest)) {
        const durationMs = Math.max(0, now().getTime() - startedAt);
        checkedMs = now().getTime();
        log.info({ outcome: 'unchanged', bytes: 0, durationMs }, 'Primary replica pull unchanged');
        return { outcome: 'unchanged', bytes: 0, at: latest.at };
      }

      const archiveRes = await fetchFn(new URL('/node/backup/latest', primaryUrl), { headers });
      if (!archiveRes.ok || !archiveRes.body) throw new Error('Archive request failed');

      await ensureSafeAncestors();
      await mkdir(replicasDir, { recursive: true, mode: 0o700 });
      await cleanPartials();

      const nowMs = now().getTime();
      const targetMs = latest && nowMs <= latest.at ? latest.at + 1 : nowMs;
      const folderName = formatReplicaTimestamp(targetMs);
      partialDir = join(replicasDir, `${folderName}${PARTIAL_SUFFIX}`);
      await mkdir(partialDir, { recursive: true, mode: 0o700 });

      const { manifest: extractedManifest, totalBytes } = await extractReplicaArchive(
        Readable.from(webBodyToAsyncIterable(archiveRes.body)),
        partialDir,
        { maxBytes: maxArchiveBytes },
      );
      await verifyReplicaDatabases(partialDir, extractedManifest);
      await writeFile(join(partialDir, 'manifest.json'), JSON.stringify(extractedManifest), { mode: 0o600 });

      const finalDir = join(replicasDir, folderName);
      await rename(partialDir, finalDir);
      partialDir = null;

      const allValid = await listValidDirs();
      const maxKeep = Math.max(1, Math.floor(keep));
      if (allValid.length > maxKeep) {
        const toRemove = allValid.slice(0, allValid.length - maxKeep);
        for (const old of toRemove) {
          const oldPath = join(replicasDir, old.name);
          await assertNoSymlinkTree(oldPath);
          await rm(oldPath, { recursive: true, force: true });
        }
      }

      const durationMs = Math.max(0, now().getTime() - startedAt);
      checkedMs = targetMs;
      log.info({ outcome: 'pulled', bytes: totalBytes, durationMs }, 'Primary replica pull succeeded');
      return { outcome: 'pulled', bytes: totalBytes, at: targetMs };
    } catch {
      if (partialDir) {
        try {
          await ensureSafeAncestors();
          if (await info(partialDir)) {
            await assertNoSymlinkTree(partialDir);
            await rm(partialDir, { recursive: true, force: true });
          }
        } catch {
          // Leave unsafe partial tree untouched if symlink checks fail.
        }
      }
      const durationMs = Math.max(0, now().getTime() - startedAt);
      log.warn({ outcome: 'failed', durationMs }, 'Primary replica pull failed');
      return { outcome: 'failed', at: latest?.at ?? null };
    }
  }

  async function latestReplica(): Promise<{
    folder: string;
    folderName: string;
    at: number;
    checkedAt: number;
    manifest: ReplicaManifest;
  } | null> {
    try {
      const valid = await listValidDirs();
      const newest = valid.at(-1);
      if (!newest) return null;
      return {
        folder: join(replicasDir, newest.name),
        folderName: newest.name,
        at: newest.at,
        checkedAt: Math.max(newest.at, checkedMs ?? 0),
        manifest: newest.manifest,
      };
    } catch {
      return null;
    }
  }

  return {
    state: () => queue.add(readState),
    latestReplica: () => queue.add(latestReplica),
    pull() {
      running ??= queue.add(doPull).finally(() => {
        running = undefined;
      });
      return running;
    },
    async close() {
      await queue.onIdle();
    },
  };
}

export type ReplicaSecondary = ReturnType<typeof createReplicaSecondary>;

/**
 * Pulls once the link is up, on every reconnect, then every `intervalMs` counted from the last connect or tick, so a
 * flapping link never pulls twice inside the interval by timer. A repeated "connected" report is ignored.
 */
export function startReplicaSchedule(
  service: Pick<ReplicaSecondary, 'pull'>,
  { intervalMs = REPLICA_INTERVAL_MS }: { intervalMs?: number } = {},
) {
  let connected = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pull = () => void service.pull().catch(() => undefined);
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      arm();
      // While the link is down a pull can only fail; the reconnect pulls at once.
      if (connected) pull();
    }, intervalMs);
    timer.unref();
  };
  arm();
  return {
    notifyConnected(up: boolean) {
      if (stopped || up === connected) return;
      connected = up;
      if (!up) return;
      arm();
      pull();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
