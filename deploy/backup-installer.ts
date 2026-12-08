import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { desktopDirectories, diff, fillTemplate, systemdPath } from './installer.ts';
import { hasPlaceholder, REQUIRED_ENV_KEYS } from './restic-backup.ts';

export type BackupUnitFiles = {
  service: string | null;
  timer: string | null;
};

export type BackupTemplates = {
  service: string;
  timer: string;
};

type BackupInstallState = {
  version: 1;
  original: BackupUnitFiles;
  installed: BackupUnitFiles;
  pending?: BackupUnitFiles;
};

type BackupPlan = { next: BackupUnitFiles; state: BackupInstallState | null };

export type BackupFs = {
  lstatSync(path: string): { isFile(): boolean; isDirectory(): boolean; mode: number };
  readFileSync(path: string, encoding: 'utf8'): string;
  writeFileSync(path: string, data: string, options?: { mode?: number; flag?: string }): void;
  mkdirSync(path: string, options?: { recursive?: boolean }): unknown;
  renameSync(oldPath: string, newPath: string): void;
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  unlinkSync(path: string): void;
  copyFileSync(src: string, dest: string, mode?: number): void;
};

export type BackupExec = (binary: string, args: string[], repo: string) => void;

const keys: (keyof BackupUnitFiles)[] = ['service', 'timer'];

const nodeBackupFs: BackupFs = {
  lstatSync: (path) => lstatSync(path),
  readFileSync: (path, encoding) => readFileSync(path, encoding),
  writeFileSync: (path, data, options) => writeFileSync(path, data, options),
  mkdirSync: (path, options) => mkdirSync(path, options),
  renameSync: (oldPath, newPath) => renameSync(oldPath, newPath),
  rmSync: (path, options) => rmSync(path, options),
  unlinkSync: (path) => unlinkSync(path),
  copyFileSync: (src, dest, mode) => copyFileSync(src, dest, mode),
};

function defaultExec(binary: string, args: string[], repo: string): void {
  execFileSync(binary, args, { cwd: repo, stdio: 'inherit' });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function defaultResticEnvFile(env: NodeJS.ProcessEnv, home: string): string {
  return join(desktopDirectories(env, home).configDir, 'hub/restic.env');
}

export function defaultBackupDir(env: NodeJS.ProcessEnv, home: string): string {
  return join(desktopDirectories(env, home).stateDir, 'backups');
}

export function parseEnvFile(text: string): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    entries[key] = value;
  }
  return entries;
}

export function validateResticEnv(
  envFile: string,
  fs: Pick<BackupFs, 'lstatSync' | 'readFileSync'> = nodeBackupFs,
): { ok: true } | { ok: false; reasons: string[] } {
  if (!isAbsolute(envFile)) {
    return { ok: false, reasons: [`Env file path must be absolute: ${envFile}`] };
  }
  let text: string;
  try {
    const stat = fs.lstatSync(envFile);
    if (!stat.isFile()) {
      return { ok: false, reasons: [`Env file is a symlink or non-regular file: ${envFile}`] };
    }
    text = fs.readFileSync(envFile, 'utf8');
  } catch (error) {
    if (isObject(error) && error.code === 'ENOENT') {
      return { ok: false, reasons: [`Missing env file: ${envFile}`] };
    }
    throw error;
  }

  const parsed = parseEnvFile(text);
  const reasons: string[] = [];
  for (const key of REQUIRED_ENV_KEYS) {
    const value = parsed[key];
    if (!value) {
      reasons.push(`Missing ${key}`);
    } else if (hasPlaceholder(value)) {
      reasons.push(`${key} still contains a placeholder`);
    }
  }
  const passwordFile = parsed.RESTIC_PASSWORD_FILE;
  if (passwordFile && !hasPlaceholder(passwordFile) && !isAbsolute(passwordFile)) {
    reasons.push('RESTIC_PASSWORD_FILE must be an absolute path');
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

export function renderBackupUnits({
  repo,
  node,
  envFile,
  backupDir,
  templates,
}: {
  repo: string;
  node: string;
  envFile: string;
  backupDir: string;
  templates: BackupTemplates;
}): { service: string; timer: string } {
  return {
    service: fillTemplate(templates.service, {
      NODE: systemdPath(node),
      REPO: systemdPath(repo),
      ENV_FILE: systemdPath(envFile),
      BACKUP_DIR: systemdPath(backupDir),
    }),
    timer: templates.timer,
  };
}

function checkOwnership(current: BackupUnitFiles, previous: BackupInstallState | null): void {
  if (!previous) {
    if (current.service !== null) throw new Error('An existing hub-backup.service is not owned by this installer');
    if (current.timer !== null) throw new Error('An existing hub-backup.timer is not owned by this installer');
    return;
  }
  for (const key of keys) {
    if (current[key] !== previous.installed[key] && current[key] !== previous.pending?.[key] && current[key] !== null) {
      throw new Error(`Owned hub-backup.${key} was changed; refusing to overwrite it`);
    }
  }
}

export function prepareBackupInstall(
  current: BackupUnitFiles,
  rendered: { service: string; timer: string },
  previous: BackupInstallState | null,
): BackupPlan & { state: BackupInstallState } {
  checkOwnership(current, previous);
  const next: BackupUnitFiles = { service: rendered.service, timer: rendered.timer };
  const original = previous ? prepareBackupUninstall(current, previous).next : current;
  return { next, state: { version: 1, original, installed: next } };
}

export function prepareBackupUninstall(current: BackupUnitFiles, previous: BackupInstallState | null): BackupPlan {
  if (!previous) return { next: current, state: null };
  checkOwnership(current, previous);
  return { next: { service: previous.original.service, timer: previous.original.timer }, state: null };
}

function isSnapshot(value: unknown): value is BackupUnitFiles {
  return isObject(value) && keys.every((key) => value[key] === null || typeof value[key] === 'string');
}

function parseState(text: string | null): BackupInstallState | null {
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  if (
    !isObject(value) ||
    value.version !== 1 ||
    !isSnapshot(value.original) ||
    !isSnapshot(value.installed) ||
    (value.pending !== undefined && !isSnapshot(value.pending))
  ) {
    throw new Error('Invalid Hub backup ownership manifest');
  }
  return {
    version: 1,
    original: value.original,
    installed: value.installed,
    ...(isSnapshot(value.pending) ? { pending: value.pending } : {}),
  };
}

function readText(path: string, fs: BackupFs): string | null {
  try {
    const stat = fs.lstatSync(path);
    if (!stat.isFile()) throw new Error(`Refusing a symlink or non-file: ${path}`);
    return fs.readFileSync(path, 'utf8');
  } catch (error) {
    if (isObject(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

function writeChange(path: string, before: string | null, after: string | null, fs: BackupFs): void {
  if (before === after) return;
  if (readText(path, fs) !== before) throw new Error(`File changed during install: ${path}`);
  if (before !== null) {
    const stamp = new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID();
    fs.copyFileSync(path, `${path}.hub-backup-${stamp}`, constants.COPYFILE_EXCL);
  }
  if (after === null) {
    fs.unlinkSync(path);
    return;
  }
  fs.mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.hub-tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(temporary, after, {
      mode: before === null ? 0o600 : fs.lstatSync(path).mode & 0o777,
      flag: 'wx',
    });
    fs.renameSync(temporary, path);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function runBackupInstaller({
  repo,
  node,
  configDir,
  stateDir,
  envFile,
  backupDir,
  templates,
  apply,
  uninstall,
  fs = nodeBackupFs,
  exec = defaultExec,
}: {
  repo: string;
  node: string;
  configDir: string;
  stateDir: string;
  envFile: string;
  backupDir: string;
  templates: BackupTemplates;
  apply: boolean;
  uninstall: boolean;
  fs?: BackupFs;
  exec?: BackupExec;
}): string {
  const paths = {
    service: join(configDir, 'systemd/user/hub-backup.service'),
    timer: join(configDir, 'systemd/user/hub-backup.timer'),
  };
  const manifest = join(stateDir, 'backup-install.json');
  const manifestBefore = readText(manifest, fs);
  const previous = parseState(manifestBefore);
  const current: BackupUnitFiles = {
    service: readText(paths.service, fs),
    timer: readText(paths.timer, fs),
  };
  const rendered = renderBackupUnits({ repo, node, envFile, backupDir, templates });
  const plan = uninstall
    ? prepareBackupUninstall(current, previous)
    : prepareBackupInstall(current, rendered, previous);
  const changed = keys.filter((key) => current[key] !== plan.next[key]);
  const manifestAfter = plan.state === null ? null : JSON.stringify(plan.state, null, 2) + '\n';
  const envCheck = uninstall ? null : validateResticEnv(envFile, fs);

  const output = [
    apply ? 'Apply' : 'Dry run: no files or services changed',
    uninstall ? 'Uninstall off-site backup timer' : 'Install off-site backup timer',
    `Node: ${node}`,
    `Backup dir: ${backupDir}`,
    `Env file: ${envFile}`,
    ...(envCheck ? [envCheck.ok ? 'Env check: ok' : `Env check: REFUSED (${envCheck.reasons.join('; ')})`] : []),
    ...changed.map((key) => diff(paths[key], current[key], plan.next[key])),
    ...(manifestBefore !== manifestAfter
      ? [`${manifestAfter === null ? 'Remove' : 'Write'} ownership manifest: ${manifest}`]
      : []),
    `${changed.length} backup unit file(s) to change. Existing files are backed up before modification.`,
    ...(!uninstall
      ? ['Service: systemctl --user daemon-reload; enable --now hub-backup.timer']
      : previous
        ? ['Service: systemctl --user disable --now hub-backup.timer; daemon-reload']
        : []),
  ];

  if (!apply) return output.join('\n');

  if (!uninstall && envCheck && !envCheck.ok) {
    throw new Error(
      `Refusing to enable hub-backup.timer: ${envCheck.reasons.join('; ')}. Copy deploy/hub-backup.env.example to ${envFile} and fill all placeholders.`,
    );
  }

  for (const key of keys) {
    if (readText(paths[key], fs) !== current[key]) throw new Error(`File changed during install: ${paths[key]}`);
  }
  if (readText(manifest, fs) !== manifestBefore) throw new Error('Ownership manifest changed during install');

  if (uninstall && previous) exec('systemctl', ['--user', 'disable', '--now', 'hub-backup.timer'], repo);

  const stagedManifest =
    !uninstall && changed.length > 0 && plan.state !== null
      ? JSON.stringify({ ...plan.state, pending: current }, null, 2) + '\n'
      : manifestBefore;
  if (!uninstall) writeChange(manifest, manifestBefore, stagedManifest, fs);
  for (const key of changed) writeChange(paths[key], current[key], plan.next[key], fs);
  writeChange(manifest, uninstall ? manifestBefore : stagedManifest, manifestAfter, fs);

  if (!uninstall || previous) exec('systemctl', ['--user', 'daemon-reload'], repo);
  if (!uninstall) exec('systemctl', ['--user', 'enable', '--now', 'hub-backup.timer'], repo);

  return output.join('\n');
}
