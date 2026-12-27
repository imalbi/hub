import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { recordOffsite } from '../apps/server/src/core/offsite.ts';
import { desktopDirectories } from './installer.ts';

export const REQUIRED_ENV_KEYS = [
  'RESTIC_REPOSITORY',
  'RESTIC_PASSWORD_FILE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
] as const;

const DATE_FOLDER = /^\d{4}-\d{2}-\d{2}$/;
const PLACEHOLDER_PREFIX = /^(?:CHANGE_ME|REPLACE_ME|TODO|YOUR_)/i;

export type BackupTargetFs = {
  readdirSync(
    path: string,
    options: { withFileTypes: true },
  ): { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[];
  lstatSync(path: string): { isDirectory(): boolean; isSymbolicLink(): boolean };
};

export type ResticExec = (binary: string, args: string[]) => void;

const nodeTargetFs: BackupTargetFs = {
  readdirSync: (path, options) => readdirSync(path, options),
  lstatSync: (path) => lstatSync(path),
};

function defaultExec(binary: string, args: string[]): void {
  execFileSync(binary, args, { stdio: 'inherit' });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isValidDateFolder(name: string): boolean {
  if (!DATE_FOLDER.test(name)) return false;
  const [yearText, monthText, dayText] = name.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day;
}

export function hasPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.includes('<') || trimmed.includes('>')) return true;
  if (PLACEHOLDER_PREFIX.test(trimmed)) return true;
  return /\bexample\.com\b/i.test(trimmed);
}

export function collectBackupTargets(backupDir: string, fs: BackupTargetFs = nodeTargetFs): string[] {
  const rootStat = fs.lstatSync(backupDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Backup directory is not a regular directory: ${backupDir}`);
  }
  const entries = fs.readdirSync(backupDir, { withFileTypes: true });
  const dated: string[] = [];
  for (const entry of entries) {
    if (!isValidDateFolder(entry.name)) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(`Unsafe dated backup entry (symlink or non-directory): ${join(backupDir, entry.name)}`);
    }
    dated.push(entry.name);
  }
  const targets = dated.toSorted().map((name) => join(backupDir, name));

  const replicasRoot = join(backupDir, 'replicas');
  try {
    const replicasStat = fs.lstatSync(replicasRoot);
    if (replicasStat.isSymbolicLink()) {
      throw new Error(`Unsafe replicas directory (symlink): ${replicasRoot}`);
    }
    if (replicasStat.isDirectory()) {
      const primaryReplica = join(replicasRoot, 'primary');
      const primaryStat = fs.lstatSync(primaryReplica);
      if (primaryStat.isSymbolicLink() || !primaryStat.isDirectory()) {
        throw new Error(`Unsafe replica directory (symlink or non-directory): ${primaryReplica}`);
      }
      targets.push(primaryReplica);
    }
  } catch (error) {
    if (!(isObject(error) && error.code === 'ENOENT')) throw error;
  }

  if (targets.length === 0) {
    throw new Error(`No dated backup folders or replicas/primary found in ${backupDir}`);
  }
  return targets;
}

export function runResticBackup({
  backupDir,
  env = process.env,
  resticBin = 'restic',
  subset = '5%',
  exec = defaultExec,
  fs = nodeTargetFs,
}: {
  backupDir: string;
  env?: Record<string, string | undefined>;
  resticBin?: string;
  subset?: string;
  exec?: ResticExec;
  fs?: BackupTargetFs;
}): { targets: string[] } {
  const missingOrPlaceholder: string[] = [];
  for (const key of REQUIRED_ENV_KEYS) {
    const value = env[key];
    if (!value || hasPlaceholder(value)) missingOrPlaceholder.push(key);
  }
  if (missingOrPlaceholder.length > 0) {
    throw new Error(
      `Missing or placeholder restic environment values: ${missingOrPlaceholder.join(', ')}. Configure the env file first.`,
    );
  }
  const passwordFile = env.RESTIC_PASSWORD_FILE;
  if (!passwordFile || !isAbsolute(passwordFile)) {
    throw new Error('RESTIC_PASSWORD_FILE must be an absolute path');
  }

  const targets = collectBackupTargets(backupDir, fs);
  exec(resticBin, ['backup', ...targets]);
  exec(resticBin, ['forget', '--keep-daily', '7', '--keep-weekly', '4', '--keep-monthly', '6', '--prune']);
  exec(resticBin, ['check', `--read-data-subset=${subset}`]);
  return { targets };
}

function parseCliArgs(args: readonly string[], env: NodeJS.ProcessEnv, home: string) {
  let backupDir = join(desktopDirectories(env, home).stateDir, 'backups');
  let help = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--help') {
      help = true;
    } else if (arg === '--backup-dir') {
      const value = args[index + 1];
      if (!value) throw new Error('Missing value for --backup-dir');
      backupDir = value;
      index++;
    } else {
      throw new Error('Unknown option. Use --help.');
    }
  }
  return { help, backupDir };
}

if (import.meta.main) {
  try {
    const { help, backupDir } = parseCliArgs(process.argv.slice(2), process.env, homedir());
    if (help) {
      process.stdout.write(
        'Usage: node deploy/restic-backup.ts [--backup-dir <path>]\nBacks up dated Hub backups and replicas/primary/ with restic, applies 7d/4w/6m retention, and runs a 5% check.\n',
      );
    } else {
      const { targets } = runResticBackup({ backupDir });
      // Only here, after backup, retention and check all passed: Sistema reads it.
      await recordOffsite(backupDir, Date.now());
      process.stdout.write(`Restic backup completed for ${targets.length} target(s).\n`);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Restic backup failed'}\n`);
    process.exitCode = 1;
  }
}
