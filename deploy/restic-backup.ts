import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { recordOffsite } from '../apps/server/src/core/offsite.ts';
import { desktopDirectories } from './installer.ts';

const DATE_FOLDER = /^\d{4}-\d{2}-\d{2}$/;

export type BackupTargetFs = {
  readdirSync(
    path: string,
    options: { withFileTypes: true },
  ): { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[];
  lstatSync(path: string): { isDirectory(): boolean; isSymbolicLink(): boolean };
};

export type ResticExec = (binary: string, args: string[], env: NodeJS.ProcessEnv) => void;

export type SecretToolExec = (binary: string, args: string[]) => string;

const nodeTargetFs: BackupTargetFs = {
  readdirSync: (path, options) => readdirSync(path, options),
  lstatSync: (path) => lstatSync(path),
};

function defaultExec(binary: string, args: string[], env: NodeJS.ProcessEnv): void {
  execFileSync(binary, args, { env, stdio: 'inherit' });
}

function defaultSecretTool(binary: string, args: string[]): string {
  // The timeout bounds an unlock prompt nobody answers.
  return execFileSync(binary, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
}

const lookupArgs = (name: string) => ['lookup', 'service', 'hub-backup', 'key', name];

export function resticEnvFromKeyring(secretTool: SecretToolExec = defaultSecretTool) {
  const missing: string[] = [];
  const read = (name: string): string => {
    let value = '';
    try {
      value = secretTool('secret-tool', lookupArgs(name)).trim();
    } catch {
      // Dropped on purpose: an execFileSync error can carry the secret on stdout.
    }
    if (!value) missing.push(name);
    return value;
  };
  const accessKeyId = read('access-key-id');
  const secretAccessKey = read('secret-access-key');
  const endpoint = read('endpoint');
  // Presence only: restic reads it itself through RESTIC_PASSWORD_COMMAND.
  read('restic-password');
  if (missing.length > 0) {
    throw new Error(
      `Missing keyring entries for service hub-backup: ${missing.join(', ')}. Store them with secret-tool (see docs/backup.md), or check that secret-tool is installed and the keyring is unlocked.`,
    );
  }
  return {
    AWS_ACCESS_KEY_ID: accessKeyId,
    AWS_SECRET_ACCESS_KEY: secretAccessKey,
    RESTIC_REPOSITORY: `s3:${endpoint.replace(/\/+$/, '')}/hub-backup/hub`,
    RESTIC_PASSWORD_COMMAND: ['secret-tool', ...lookupArgs('restic-password')].join(' '),
  };
}

export function resticProcessEnv(
  resticEnv: Record<string, string>,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = { ...base };
  // Inherited values would win over, or conflict with, the keyring ones.
  delete env.RESTIC_PASSWORD;
  delete env.RESTIC_PASSWORD_FILE;
  delete env.RESTIC_REPOSITORY_FILE;
  return { ...env, ...resticEnv };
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
  env = resticProcessEnv(resticEnvFromKeyring()),
  resticBin = 'restic',
  subset = '5%',
  exec = defaultExec,
  fs = nodeTargetFs,
}: {
  backupDir: string;
  env?: NodeJS.ProcessEnv;
  resticBin?: string;
  subset?: string;
  exec?: ResticExec;
  fs?: BackupTargetFs;
}): { targets: string[] } {
  const targets = collectBackupTargets(backupDir, fs);
  exec(resticBin, ['backup', ...targets], env);
  // Grouping by path too (restic's default) would keep every snapshot: the dated folders change daily.
  exec(
    resticBin,
    ['forget', '--group-by', 'host', '--keep-daily', '7', '--keep-weekly', '4', '--keep-monthly', '6', '--prune'],
    env,
  );
  exec(resticBin, ['check', `--read-data-subset=${subset}`], env);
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
