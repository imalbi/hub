import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { localDate } from './backup.ts';
import type { CoreConfig } from './config-schema.ts';
import { resolveNodeTokenPath } from './node-token-file.ts';
import {
  replicaManifestSchema,
  TIMESTAMP_FOLDER,
  verifyReplicaDatabases,
  type ReplicaManifest,
} from './replica-archive.ts';
import { readServerPrivacy, serverPrivacyPath, withServerPrivacy } from './server-privacy.ts';

export const fallbackMarkerSchema = z.strictObject({
  version: z.literal(1),
  since: z.number().int().nonnegative(),
  replicaFolder: z.string().regex(TIMESTAMP_FOLDER),
  replicaAt: z.number().int().nonnegative(),
  manifest: replicaManifestSchema,
});

export type FallbackMarker = z.infer<typeof fallbackMarkerSchema>;

export const fallbackNoticeSchema = z.strictObject({
  version: z.literal(1),
  backupDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  backupFolder: z.string().min(1),
  at: z.number().int().nonnegative(),
});

export type FallbackNotice = z.infer<typeof fallbackNoticeSchema>;

export type FallbackRuntime = FallbackMarker & {
  returnToUrl: string;
  tokenPath: string;
  normalDbPath: string;
};

const backupDoneSchema = z.strictObject({
  backupFolder: z.string().min(1),
  at: z.number().int().nonnegative(),
});

export function fallbackFilePath(dbPath: string): string {
  return join(dirname(dbPath), 'fallback.json');
}

export function fallbackDirPath(dbPath: string): string {
  return join(dirname(dbPath), 'fallback');
}

export function fallbackDbPath(dbPath: string): string {
  return join(fallbackDirPath(dbPath), 'hub.db');
}

export function fallbackNoticeFilePath(dbPath: string): string {
  return join(dirname(dbPath), 'fallback-notice.json');
}

export function restorePendingDirPath(dbPath: string): string {
  return join(dirname(dbPath), 'restore-pending');
}

export function restorePendingPartialDirPath(dbPath: string): string {
  return join(dirname(dbPath), 'restore-pending.partial');
}

export function resolveBackupRoot(dbPath: string, backupDir?: string): string {
  return resolve(backupDir ?? join(dirname(dbPath), 'backups'));
}

export function primaryReplicasDirPath(dbPath: string, backupDir?: string): string {
  return join(resolveBackupRoot(dbPath, backupDir), 'replicas', 'primary');
}

async function safeStat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function assertNoSymlinks(path: string): Promise<void> {
  const entry = await safeStat(path);
  if (!entry) return;
  if (entry.isSymbolicLink()) {
    throw new Error(`Unsafe symbolic link at ${path}`);
  }
  if (entry.isDirectory()) {
    for (const child of await readdir(path)) {
      await assertNoSymlinks(join(path, child));
    }
  } else if (!entry.isFile()) {
    throw new Error(`Unsafe filesystem entry at ${path}`);
  }
}

async function assertSafeParents(targetPath: string, stopAt: string): Promise<void> {
  const root = resolve(stopAt);
  let current = resolve(targetPath);
  while (true) {
    const entry = await safeStat(current);
    if (entry?.isSymbolicLink()) {
      throw new Error(`Unsafe symbolic link ancestor at ${current}`);
    }
    if (entry && !entry.isDirectory()) {
      throw new Error(`Non-directory ancestor at ${current}`);
    }
    if (current === root) return;
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

async function choosePreRestoreBackupDir(backupRoot: string, date: string): Promise<string> {
  const candidates = [date, `${date}-pre-restore`];
  for (let i = 1; i <= 99; i += 1) {
    candidates.push(`${date}-pre-restore-${i}`);
  }
  for (const name of candidates) {
    const full = join(backupRoot, name);
    const info = await safeStat(full);
    if (!info) return full;
    if (info.isDirectory()) {
      const children = await readdir(full);
      if (children.length === 0) return full;
    }
  }
  return join(backupRoot, `${date}-pre-restore-${Date.now()}`);
}

async function copyDatabaseWithSidecars(srcDb: string, destDb: string): Promise<void> {
  await mkdir(dirname(destDb), { recursive: true, mode: 0o700 });
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${srcDb}${suffix}`;
    const info = await safeStat(src);
    if (!info) continue;
    if (!info.isFile()) throw new Error(`Unsafe database sidecar at ${src}`);
    await copyFile(src, `${destDb}${suffix}`);
  }
}

async function collectLiveDatabases(stateDir: string): Promise<string[]> {
  const found: string[] = [];
  const mainDb = join(stateDir, 'hub.db');
  const mainInfo = await safeStat(mainDb);
  if (mainInfo?.isFile()) {
    found.push('hub.db');
  }
  const modulesDir = join(stateDir, 'modules');
  const modulesInfo = await safeStat(modulesDir);
  if (modulesInfo?.isDirectory()) {
    for (const name of (await readdir(modulesDir)).toSorted()) {
      if (!name.endsWith('.db')) continue;
      const modInfo = await safeStat(join(modulesDir, name));
      if (modInfo?.isFile()) {
        found.push(join('modules', name));
      }
    }
  }
  return found;
}

async function cleanBackupPartials(backupRoot: string): Promise<void> {
  const info = await safeStat(backupRoot);
  if (!info?.isDirectory()) return;
  for (const name of await readdir(backupRoot)) {
    if (!name.endsWith('.partial')) continue;
    const full = join(backupRoot, name);
    await assertNoSymlinks(full);
    await rm(full, { recursive: true, force: true });
  }
}

export async function applyPendingRestore({
  dbPath,
  backupDir,
  now = () => new Date(),
}: {
  dbPath: string;
  backupDir?: string;
  now?: () => Date;
}): Promise<{ applied: boolean; backupFolder?: string }> {
  const stateDir = resolve(dirname(dbPath));
  const partialStage = restorePendingPartialDirPath(dbPath);
  if (await safeStat(partialStage)) {
    await assertNoSymlinks(partialStage);
    await rm(partialStage, { recursive: true, force: true });
  }

  const pendingDir = restorePendingDirPath(dbPath);
  const pendingInfo = await safeStat(pendingDir);
  if (!pendingInfo) {
    return { applied: false };
  }
  if (!pendingInfo.isDirectory()) {
    throw new Error('Unsafe restore-pending entry');
  }
  await assertNoSymlinks(pendingDir);

  const manifestRaw: unknown = JSON.parse(await readFile(join(pendingDir, 'manifest.json'), 'utf8'));
  const manifest = replicaManifestSchema.parse(manifestRaw);
  await verifyReplicaDatabases(pendingDir, manifest);

  const backupRoot = resolve(backupDir ?? join(stateDir, 'backups'));
  await mkdir(backupRoot, { recursive: true, mode: 0o700 });
  await cleanBackupPartials(backupRoot);

  const markerPath = join(pendingDir, '.backup-done');
  let backupFolder: string;
  const markerInfo = await safeStat(markerPath);
  if (markerInfo) {
    if (!markerInfo.isFile()) throw new Error('Unsafe restore backup marker');
    const parsed = backupDoneSchema.parse(JSON.parse(await readFile(markerPath, 'utf8')));
    backupFolder = parsed.backupFolder;
  } else {
    const destBackup = await choosePreRestoreBackupDir(backupRoot, localDate(now()));
    const tempBackup = `${destBackup}.partial`;
    await mkdir(tempBackup, { recursive: true, mode: 0o700 });
    const liveDbs = await collectLiveDatabases(stateDir);
    for (const rel of liveDbs) {
      await copyDatabaseWithSidecars(join(stateDir, rel), join(tempBackup, rel));
    }
    await rename(tempBackup, destBackup);
    backupFolder = relative(backupRoot, destBackup) || destBackup;
    await writeFile(markerPath, JSON.stringify({ backupFolder, at: now().getTime() }), { mode: 0o600 });
  }

  for (const file of manifest.files) {
    const sourceFile = join(pendingDir, file.name);
    const destFile = resolve(stateDir, file.name);
    if (!destFile.startsWith(`${stateDir}/`)) {
      throw new Error(`Unsafe restore destination for ${file.name}`);
    }
    await mkdir(dirname(destFile), { recursive: true, mode: 0o700 });
    await assertSafeParents(dirname(destFile), stateDir);

    const existingDest = await safeStat(destFile);
    if (existingDest && !existingDest.isFile()) {
      throw new Error(`Refusing to overwrite non-file at ${destFile}`);
    }

    const tempDest = `${destFile}.restoring`;
    if (await safeStat(tempDest)) {
      await rm(tempDest, { force: true });
    }
    await copyFile(sourceFile, tempDest);
    await rename(tempDest, destFile);
    await rm(`${destFile}-wal`, { force: true });
    await rm(`${destFile}-shm`, { force: true });
  }

  await verifyReplicaDatabases(stateDir, manifest);
  await rm(pendingDir, { recursive: true, force: true });
  return { applied: true, backupFolder };
}

// The shared theme is stored on the PC (its procedures run on the desktop): the server's table is never the choice.
function carryThemeChoice(fromDb: string, toDb: string): void {
  try {
    const from = new DatabaseSync(fromDb, { readOnly: true });
    const to = new DatabaseSync(toDb);
    try {
      const row = from.prepare('SELECT choice, updated_at FROM theme_choice WHERE id = 1').get();
      to.exec('DELETE FROM theme_choice');
      if (row) {
        const insert = to.prepare('INSERT INTO theme_choice (id, choice, updated_at) VALUES (1, ?, ?)');
        insert.run(row.choice ?? null, row.updated_at ?? null);
      }
    } finally {
      from.close();
      to.close();
    }
  } catch {
    // A missing or damaged theme table must never stop the fallback: it only starts without the shared theme.
  }
}

// The way back: a theme chosen during the fallback returns to the PC, unless the PC's row is newer.
// shortcut: sharing turned off during the fallback leaves no row and is not copied back; needs a timestamped null.
function returnThemeChoice(fallbackDb: string, pcDb: string): void {
  try {
    const from = new DatabaseSync(fallbackDb, { readOnly: true });
    const to = new DatabaseSync(pcDb);
    try {
      const row = from.prepare('SELECT choice, updated_at FROM theme_choice WHERE id = 1').get();
      if (!row) return;
      to.prepare(
        `INSERT INTO theme_choice (id, choice, updated_at) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET choice = excluded.choice, updated_at = excluded.updated_at
         WHERE excluded.updated_at > theme_choice.updated_at`,
      ).run(row.choice ?? null, row.updated_at ?? null);
    } finally {
      from.close();
      to.close();
    }
  } catch {
    // A missing or damaged theme table must never stop the boot.
  }
}

async function copyVerifiedReplicaToFallback(
  replicaDir: string,
  fallbackDir: string,
  manifest: ReplicaManifest,
  pcDbPath: string,
): Promise<void> {
  await assertNoSymlinks(replicaDir);
  await verifyReplicaDatabases(replicaDir, manifest);
  const partialDir = `${fallbackDir}.partial`;
  if (await safeStat(partialDir)) {
    await assertNoSymlinks(partialDir);
    await rm(partialDir, { recursive: true, force: true });
  }
  await mkdir(partialDir, { recursive: true, mode: 0o700 });
  try {
    for (const file of manifest.files) {
      const target = join(partialDir, file.name);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await copyFile(join(replicaDir, file.name), target);
    }
    await verifyReplicaDatabases(partialDir, manifest);
    // After the hash check, before the rename: a crash in between redoes the whole copy.
    carryThemeChoice(pcDbPath, join(partialDir, 'hub.db'));
    await rename(partialDir, fallbackDir);
  } catch (error) {
    await rm(partialDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function readFallbackNotice(dbPath: string): Promise<FallbackNotice | undefined> {
  const noticePath = fallbackNoticeFilePath(dbPath);
  const info = await safeStat(noticePath);
  if (!info) return undefined;
  if (!info.isFile()) return undefined;
  try {
    const raw: unknown = JSON.parse(await readFile(noticePath, 'utf8'));
    return fallbackNoticeSchema.parse(raw);
  } catch {
    return undefined;
  }
}

export async function clearFallbackNotice(dbPath: string): Promise<void> {
  await rm(fallbackNoticeFilePath(dbPath), { force: true });
}

export type ServerBootResult<TConfig extends CoreConfig = CoreConfig> = {
  dbPath: string;
  config: TConfig;
  fallback?: FallbackRuntime;
  fallbackNotice?: FallbackNotice;
};

export async function prepareSecondaryBoot<TConfig extends CoreConfig>({
  dbPath,
  config,
  backupDir = config.backup.dir,
}: {
  dbPath: string;
  config: TConfig;
  backupDir?: string;
}): Promise<ServerBootResult<TConfig>> {
  const markerPath = fallbackFilePath(dbPath);
  const fallbackDir = fallbackDirPath(dbPath);
  const partialFallbackDir = `${fallbackDir}.partial`;
  if (await safeStat(partialFallbackDir)) {
    await assertNoSymlinks(partialFallbackDir);
    await rm(partialFallbackDir, { recursive: true, force: true });
  }

  const markerInfo = await safeStat(markerPath);
  if (!markerInfo || config.server.role !== 'secondary' || !config.server.primary) {
    if (!markerInfo && (await safeStat(fallbackDir))) {
      // After a push, writes made between the pushed snapshot and the exit live only here: keep, never delete.
      await assertNoSymlinks(fallbackDir);
      returnThemeChoice(fallbackDbPath(dbPath), dbPath);
      const backupRoot = resolveBackupRoot(dbPath, backupDir);
      await mkdir(backupRoot, { recursive: true, mode: 0o700 });
      await rename(fallbackDir, join(backupRoot, `${localDate(new Date())}-fallback-${Date.now()}`));
    }
    const fallbackNotice = await readFallbackNotice(dbPath);
    return { dbPath, config, ...(fallbackNotice ? { fallbackNotice } : {}) };
  }

  if (!markerInfo.isFile()) {
    throw new Error('Unsafe fallback marker file');
  }
  const rawMarker: unknown = JSON.parse(await readFile(markerPath, 'utf8'));
  const marker = fallbackMarkerSchema.parse(rawMarker);

  const existingFallbackDb = await safeStat(fallbackDbPath(dbPath));
  if (!existingFallbackDb) {
    if (await safeStat(fallbackDir)) {
      await assertNoSymlinks(fallbackDir);
      await rm(fallbackDir, { recursive: true, force: true });
    }
    const replicaDir = join(primaryReplicasDirPath(dbPath, backupDir), marker.replicaFolder);
    await copyVerifiedReplicaToFallback(replicaDir, fallbackDir, marker.manifest, dbPath);
  }

  const standaloneConfig: TConfig = {
    ...config,
    server: {
      ...config.server,
      role: 'standalone',
      primary: undefined,
    },
  };

  return {
    dbPath: fallbackDbPath(dbPath),
    config: withServerPrivacy(standaloneConfig, await readServerPrivacy(serverPrivacyPath(dbPath))),
    fallback: {
      ...marker,
      returnToUrl: config.server.primary.url,
      tokenPath: resolveNodeTokenPath(dbPath, config.server.primary.tokenFile),
      normalDbPath: dbPath,
    },
  };
}

export async function prepareServerBoot<TConfig extends CoreConfig>({
  dbPath,
  config,
  backupDir,
  now,
}: {
  dbPath: string;
  config: TConfig;
  backupDir?: string;
  now?: () => Date;
}): Promise<ServerBootResult<TConfig>> {
  if (config.server.role === 'primary') {
    await applyPendingRestore({ dbPath, backupDir, now });
  }
  return prepareSecondaryBoot({ dbPath, config, backupDir });
}
