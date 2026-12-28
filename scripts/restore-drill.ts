import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { resticEnvFromKeyring, resticProcessEnv, type SecretToolExec } from '../deploy/restic-backup.ts';

export type DrillExec = (binary: string, args: string[], env: NodeJS.ProcessEnv) => void;

export type RestoreDrillOptions = {
  sourceDir?: string;
  restic?: boolean;
  requireNonEmpty?: boolean;
  resticBin?: string;
  exec?: DrillExec;
  secretTool?: SecretToolExec;
  repoRoot?: string;
  onTempDir?: (dir: string) => void;
};

export type RestoreDrillResult = {
  ok: true;
  sourceDir: string;
  checkedDbs: string[];
  health: { ok: true; role: string };
  counts: {
    notes: number;
    calendar: number;
    devices: number;
  };
};

function parseHealthResponse(value: unknown): { ok: true; role: string } {
  if (!isObject(value) || !isObject(value.result) || !isObject(value.result.data)) {
    throw new Error('Unexpected health response shape');
  }
  const { ok, role } = value.result.data;
  if (ok !== true || typeof role !== 'string') {
    throw new Error('Unexpected health payload');
  }
  return { ok: true, role };
}

const DEFAULT_REPO_ROOT = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');

function defaultExec(binary: string, args: string[], env: NodeJS.ProcessEnv): void {
  execFileSync(binary, args, { env, stdio: 'inherit' });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a free port');
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}

async function assertRegularDir(path: string, label: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} must be a regular directory: ${path}`);
  }
}

async function copyBackupFiles(sourceDir: string, dataDir: string): Promise<string[]> {
  await assertRegularDir(sourceDir, 'Backup source');
  const checked: string[] = [];

  const sourceCore = join(sourceDir, 'hub.db');
  const coreStat = await lstat(sourceCore);
  if (coreStat.isSymbolicLink() || !coreStat.isFile() || coreStat.size === 0) {
    throw new Error(`Invalid or empty core database: ${sourceCore}`);
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const targetCore = join(dataDir, 'hub.db');
  await copyFile(sourceCore, targetCore);
  checked.push('hub.db');

  const sourceModules = join(sourceDir, 'modules');
  try {
    const modRootStat = await lstat(sourceModules);
    if (modRootStat.isSymbolicLink() || !modRootStat.isDirectory()) {
      throw new Error(`Unsafe modules directory: ${sourceModules}`);
    }
    const targetModules = join(dataDir, 'modules');
    await mkdir(targetModules, { recursive: true, mode: 0o700 });
    const entries = await readdir(sourceModules, { withFileTypes: true });
    for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.name.endsWith('.db')) continue;
      const src = join(sourceModules, entry.name);
      const stat = await lstat(src);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
        throw new Error(`Invalid module database file: ${src}`);
      }
      await copyFile(src, join(targetModules, entry.name));
      checked.push(join('modules', entry.name));
    }
  } catch (error) {
    if (!(isObject(error) && error.code === 'ENOENT')) throw error;
  }

  return checked;
}

function checkSqliteIntegrity(dbFile: string, label: string): void {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const rows = db.prepare('PRAGMA integrity_check').all();
    if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') {
      const detail = rows.map((row) => String(row.integrity_check ?? '')).join('; ');
      throw new Error(detail || 'unexpected integrity_check output');
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Integrity check failed for ${label}: ${reason}`, { cause: error });
  } finally {
    db?.close();
  }
}

async function findRestoredSourceDirs(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && entry.name === 'hub.db') {
        found.push(dir);
      } else if (entry.isDirectory() && !entry.name.endsWith('.partial') && !entry.name.endsWith('.previous')) {
        await walk(join(dir, entry.name));
      }
    }
  }
  await walk(root);
  return found.toSorted((a, b) => basename(b).localeCompare(basename(a)) || b.localeCompare(a));
}

async function waitForServerHealth(
  port: number,
  child: ReturnType<typeof spawn>,
  stderrRef: { text: string },
): Promise<{ ok: true; role: string }> {
  const deadline = Date.now() + 15_000;
  let lastError = 'Server did not respond before timeout';
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Isolated server exited early (code ${child.exitCode})${stderrRef.text ? `: ${stderrRef.text.trim()}` : ''}`,
      );
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/trpc/health`);
      if (response.ok) {
        const parsed = parseHealthResponse(await response.json());
        if (parsed.role !== 'standalone') {
          throw new Error(`Expected standalone role, got ${parsed.role}`);
        }
        return parsed;
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `Isolated server failed health check (${lastError})${stderrRef.text ? `: ${stderrRef.text.trim()}` : ''}`,
  );
}

async function stopChildByPid(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const closed = once(child, 'close');
  try {
    process.kill(child.pid, 'SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        // Process already exited.
      }
    }
  }, 5_000);
  try {
    await closed;
  } finally {
    clearTimeout(timer);
  }
}

function readTableCounts(dbPath: string): { notes: number; calendar: number; devices: number } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const countOf = (table: string): number => {
      const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get();
      if (!row || typeof row.count !== 'number') {
        throw new Error(`Could not read row count from ${table}`);
      }
      return row.count;
    };
    return {
      notes: countOf('notes'),
      calendar: countOf('calendar_events'),
      devices: countOf('devices'),
    };
  } finally {
    db.close();
  }
}

export async function runRestoreDrill({
  sourceDir,
  restic = false,
  requireNonEmpty = false,
  resticBin = 'restic',
  exec = defaultExec,
  secretTool,
  repoRoot = DEFAULT_REPO_ROOT,
  onTempDir,
}: RestoreDrillOptions): Promise<RestoreDrillResult> {
  if (!restic && !sourceDir) {
    throw new Error('Provide a backup or replica folder path, or pass --restic.');
  }

  const tempRoot = await mkdtemp(join(tmpdir(), 'hub-restore-drill-'));
  onTempDir?.(tempRoot);

  try {
    let effectiveSource = sourceDir;
    if (restic) {
      const restoredDir = join(tempRoot, 'restored');
      await mkdir(restoredDir, { recursive: true, mode: 0o700 });
      const env = resticProcessEnv(resticEnvFromKeyring(secretTool));
      exec(resticBin, ['restore', 'latest', '--target', restoredDir], env);
      const candidates = await findRestoredSourceDirs(restoredDir);
      effectiveSource = candidates[0];
      if (!effectiveSource) {
        throw new Error(`No restored folder containing hub.db found under ${restoredDir}`);
      }
    }
    if (!effectiveSource) {
      throw new Error('No backup source folder resolved');
    }

    const dataDir = join(tempRoot, 'data');
    const checkedDbs = await copyBackupFiles(effectiveSource, dataDir);
    for (const relPath of checkedDbs) {
      checkSqliteIntegrity(join(dataDir, relPath), relPath);
    }

    const tempHubDb = join(dataDir, 'hub.db');
    const tempConfig = join(tempRoot, 'config.json');
    await writeFile(tempConfig, '{}\n', { mode: 0o600 });

    const port = await freePort();
    const child = spawn(process.execPath, ['scripts/restore-drill-server.ts'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HUB_DB: tempHubDb,
        HUB_CONFIG: tempConfig,
        HUB_PORT: String(port),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const stderrRef = { text: '' };
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrRef.text += chunk.toString();
    });

    let health: { ok: true; role: string };
    try {
      health = await waitForServerHealth(port, child, stderrRef);
    } finally {
      await stopChildByPid(child);
    }

    const counts = readTableCounts(tempHubDb);
    if (requireNonEmpty) {
      const empty = (['notes', 'calendar', 'devices'] as const).filter((key) => counts[key] === 0);
      if (empty.length > 0) {
        throw new Error(`Restore drill failed: empty required table(s): ${empty.join(', ')}`);
      }
    }

    return {
      ok: true,
      sourceDir: effectiveSource,
      checkedDbs,
      health,
      counts,
    };
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

function parseCliArgs(args: readonly string[]) {
  let sourceDir: string | undefined;
  let restic = false;
  let requireNonEmpty = false;
  let help = false;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--help') {
      help = true;
    } else if (arg === '--restic') {
      restic = true;
    } else if (arg === '--require-non-empty') {
      requireNonEmpty = true;
    } else if (arg === '--source') {
      const value = args[index + 1];
      if (!value) throw new Error('Missing value for --source');
      sourceDir = value;
      index++;
    } else if (arg && !arg.startsWith('--') && sourceDir === undefined) {
      sourceDir = arg;
    } else {
      throw new Error('Unknown option. Use --help.');
    }
  }

  return { sourceDir, restic, requireNonEmpty, help };
}

if (import.meta.main) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.help) {
      process.stdout.write(
        'Usage: pnpm backup:drill [<source-dir>] [--source <dir>] [--restic] [--require-non-empty]\n' +
          'Copies a dated backup or replica (or restores the latest restic snapshot with --restic) to a temp dir,\n' +
          'verifies PRAGMA integrity_check, boots an isolated standalone server, checks core tables, and cleans up.\n',
      );
    } else {
      const result = await runRestoreDrill({
        sourceDir: parsed.sourceDir,
        restic: parsed.restic,
        requireNonEmpty: parsed.requireNonEmpty,
      });
      process.stdout.write(
        `Restore drill OK (${result.checkedDbs.join(', ')}; role=${result.health.role}; ` +
          `notes=${result.counts.notes}, calendar=${result.counts.calendar}, devices=${result.counts.devices})\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Restore drill failed'}\n`);
    process.exitCode = 1;
  }
}
