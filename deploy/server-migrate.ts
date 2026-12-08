import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBackup } from '../apps/server/src/core/backup.ts';
import { defaultModuleRoots } from '../apps/server/src/core/discovery.ts';
import { defaultDbPath } from '../apps/server/src/core/host-token.ts';
import { z } from '../apps/server/src/core/module.ts';
import {
  replicaManifestSchema,
  verifyReplicaDatabases,
  type ReplicaManifest,
} from '../apps/server/src/core/replica-archive.ts';
import { restorePendingDirPath, restorePendingPartialDirPath } from '../apps/server/src/core/replica-boot.ts';
import { snapshotDatabaseSources } from '../apps/server/src/core/replica-primary.ts';
import { formSchema, isObject, secretPaths } from '../apps/server/src/core/settings-config.ts'; // guard-private: allow Repository import path
import {
  buildRemoteRestartCommand,
  defaultDeployRun,
  discoverModuleFolders,
  execOrThrow,
  parseDeployConfig,
  pollRemoteHealth,
  resolveConfigFile,
  resolveDeployTarget,
  sshArgsFor,
  sshTransportFor,
  type DeployConfig,
  type DeployRun,
  type ParsedTarget,
} from './server-deployer.ts';

export type LocalDatabaseList = {
  corePath: string;
  modules: Array<{ name: string; relPath: string; path: string }>;
};

export type SecretKeyStatus = {
  key: string;
  present: boolean;
};

const MODULE_DB_NAME = /^([a-z][a-z\d-]{0,39})\.db$/;
const SECRET_KEY_PATH = /^[a-zA-Z0-9_.-]+$/;

const moduleDefSchema = z.object({
  name: z.string().min(1),
  config: z.custom<z.ZodType>((value) => value instanceof z.ZodType).optional(),
  settingsSchema: z.custom<z.ZodType>((value) => value instanceof z.ZodType).optional(),
  provides: z.array(z.string()).optional(),
});

export const FAILBACK_STEPS = [
  'Failback steps (PC data is untouched):',
  '  1. Edit PC config.local.json: set server.role back to "standalone" and remove server.primary.',
  '  2. Start the PC Hub service: systemctl --user start hub.service',
  '  3. The server keeps its migrated state and pre-swap backup under $HOME/.local/state/hub/backups/.',
].join('\n');

function hasTopLevelProperty(node: unknown, prop: string): boolean {
  if (!isObject(node)) return false;
  if (isObject(node.properties) && prop in node.properties) return true;
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = node[key];
    if (Array.isArray(branches) && branches.some((branch) => hasTopLevelProperty(branch, prop))) {
      return true;
    }
  }
  return false;
}

export function discoverLocalDatabases(localDbPath: string): LocalDatabaseList {
  if (!existsSync(localDbPath) || !statSync(localDbPath).isFile()) {
    throw new Error(`Missing local database: ${localDbPath}`);
  }
  const modulesDir = join(dirname(localDbPath), 'modules');
  const modules: LocalDatabaseList['modules'] = [];
  if (existsSync(modulesDir) && statSync(modulesDir).isDirectory()) {
    for (const entry of readdirSync(modulesDir, { withFileTypes: true }).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const match = MODULE_DB_NAME.exec(entry.name);
      if (!match?.[1] || !entry.isFile()) continue;
      modules.push({
        name: match[1],
        relPath: `modules/${entry.name}`,
        path: join(modulesDir, entry.name),
      });
    }
  }
  return { corePath: localDbPath, modules };
}

export async function discoverRequiredSecretKeys(
  moduleRoots: readonly string[],
  configuredModules?: readonly string[],
): Promise<string[]> {
  const discovered = discoverModuleFolders(moduleRoots).filter((item) => item.hasServer);
  const allowed = configuredModules ? new Set(configuredModules) : undefined;
  const selected = allowed ? discovered.filter((item) => allowed.has(item.name)) : discovered;
  const keys = new Set<string>();

  for (const mod of selected) {
    const imported: unknown = await import(pathToFileURL(join(mod.localPath, 'server.ts')).href);
    const parsed = z.object({ default: moduleDefSchema }).safeParse(imported);
    if (!parsed.success) continue;
    const def = parsed.data.default;
    const schema = def.settingsSchema ?? def.config;
    if (!schema) continue;
    for (const path of secretPaths(schema)) {
      if (path.length === 0) continue;
      keys.add(`modules.${def.name}.${path.join('.')}`);
    }
    if (
      (def.provides?.includes('mail') || def.name === 'mail') &&
      hasTopLevelProperty(formSchema(schema), 'accounts')
    ) {
      keys.add(`modules.${def.name}.accounts`);
    }
  }

  return [...keys];
}

export async function checkRemoteSecretKeys({
  run,
  target,
  remoteDir,
  keys,
}: {
  run: DeployRun;
  target: ParsedTarget;
  remoteDir: string;
  keys: readonly string[];
}): Promise<SecretKeyStatus[]> {
  for (const key of keys) {
    if (!SECRET_KEY_PATH.test(key)) {
      throw new Error(`Invalid secret key path: ${key}`);
    }
  }
  if (keys.length === 0) return [];

  const script = [
    'import { existsSync, readFileSync } from "node:fs";',
    'import { isAbsolute, join } from "node:path";',
    'const home = process.env.HOME ?? "";', // guard-private: allow Environment variable, not a host
    'const xdg = process.env.XDG_CONFIG_HOME && isAbsolute(process.env.XDG_CONFIG_HOME) ? process.env.XDG_CONFIG_HOME : join(home, ".config");',
    'const xdgPath = join(xdg, "hub/config.json");',
    `const configPath = process.env.HUB_CONFIG ?? (existsSync(xdgPath) ? xdgPath : join(home, ${JSON.stringify(remoteDir)}, "config.local.json"));`,
    'let cfg = {};',
    'if (existsSync(configPath)) {',
    '  const parsed = JSON.parse(readFileSync(configPath, "utf8"));',
    '  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) cfg = parsed;',
    '}',
    `const keys = ${JSON.stringify(keys)};`,
    'for (const key of keys) {',
    '  let cur = cfg;',
    '  for (const part of key.split(".")) {',
    '    cur = typeof cur === "object" && cur !== null && !Array.isArray(cur) ? cur[part] : undefined;',
    '  }',
    '  const ok = cur !== undefined && cur !== null && cur !== "" && (!Array.isArray(cur) || cur.length > 0);',
    '  process.stdout.write(`${key}=${ok ? "present" : "missing"}\\n`);',
    '}',
  ].join(' ');

  const result = await execOrThrow(
    run,
    'ssh',
    sshArgsFor(target, `node --input-type=module -e '${script}'`),
    'ssh check secret keys',
  );

  const statusMap = new Map<string, boolean>();
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const sep = line.indexOf('=');
    if (sep <= 0) continue;
    const key = line.slice(0, sep);
    const val = line.slice(sep + 1).trim();
    statusMap.set(key, val === 'present');
  }

  return keys.map((key) => ({ key, present: statusMap.get(key) === true }));
}

export async function verifyMigratedState(stateDir: string, manifestPath: string): Promise<ReplicaManifest> {
  const dbPath = join(stateDir, 'hub.db');
  for (const pendingPath of [restorePendingDirPath(dbPath), restorePendingPartialDirPath(dbPath)]) {
    const entry = await lstat(pendingPath).catch((err: unknown) => {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return undefined;
      throw err;
    });
    if (entry) {
      throw new Error(`Pending restore directory still exists: ${pendingPath}`);
    }
  }

  const raw: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
  const manifest = replicaManifestSchema.parse(raw);
  await verifyReplicaDatabases(stateDir, manifest);
  return manifest;
}

export function buildRemoteVerifyCommand(remoteDir: string): string {
  const script = [
    'import { lstat, readFile } from "node:fs/promises";',
    'import { dirname, join, resolve } from "node:path";',
    'import { pathToFileURL } from "node:url";',
    'const home = process.env.HOME ?? "";', // guard-private: allow Environment variable, not a host
    `const coreDir = join(home, ${JSON.stringify(remoteDir)}, "apps/server/src/core");`,
    'const dbPath = process.env.HUB_DB ?? join(home, ".local/state/hub/hub.db");',
    'const stateDir = resolve(dirname(dbPath));',
    'const { replicaManifestSchema, verifyReplicaDatabases } = await import(pathToFileURL(join(coreDir, "replica-archive.ts")).href);',
    'const { restorePendingDirPath, restorePendingPartialDirPath } = await import(pathToFileURL(join(coreDir, "replica-boot.ts")).href);',
    'for (const p of [restorePendingDirPath(dbPath), restorePendingPartialDirPath(dbPath)]) {',
    '  const st = await lstat(p).catch((e) => (e && e.code === "ENOENT" ? undefined : Promise.reject(e)));',
    '  if (st) throw new Error(`Pending restore directory still exists: ${p}`);',
    '}',
    'const manifestRaw = JSON.parse(await readFile(join(stateDir, "last-migrate-manifest.json"), "utf8"));',
    'const manifest = replicaManifestSchema.parse(manifestRaw);',
    'await verifyReplicaDatabases(stateDir, manifest);',
    'process.stdout.write(`verified:${manifest.files.length}\\n`);',
  ].join(' ');
  return `node --input-type=module -e '${script}'`;
}

function buildRemotePromoteCommand(): string {
  return [
    'set -eu',
    'STATE_DIR="$HOME/.local/state/hub"',
    'if [ -e "$STATE_DIR/restore-pending" ]; then',
    '  echo "Refusing to overwrite existing restore-pending" >&2',
    '  exit 1',
    'fi',
    'cp "$STATE_DIR/restore-pending.partial/manifest.json" "$STATE_DIR/last-migrate-manifest.json"',
    'chmod 600 "$STATE_DIR/last-migrate-manifest.json"',
    'mv "$STATE_DIR/restore-pending.partial" "$STATE_DIR/restore-pending"',
  ].join('\n');
}

function openReadOnlySnapshotSource(dbPath: string): DatabaseSync {
  // Use SQLite immutable=1 when no WAL/SHM sidecar exists so read-only backup creates zero sidecars on PC state.
  if (!existsSync(`${dbPath}-wal`) && !existsSync(`${dbPath}-shm`)) {
    return new DatabaseSync(`${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true });
  }
  return new DatabaseSync(dbPath, { readOnly: true });
}

function parseLocalBackupResult(stdout: string): void {
  if (!stdout.trim()) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return;
  }
  if (!isObject(parsed)) return;
  const result = parsed.result;
  if (!isObject(result)) return;
  const data = result.data;
  if (isObject(data) && data.status === 'failed') {
    throw new Error('local backup.run failed');
  }
}

export async function runServerMigrate({
  moduleRoots,
  deployConfig,
  envTarget,
  localDbPath,
  localPort = 4180,
  apply,
  checkSecrets = false,
  run = defaultDeployRun,
  pollAttempts = 10,
  pollDelayMs = 1000,
  sleep = (ms) => delay(ms),
}: {
  moduleRoots: readonly string[];
  deployConfig: DeployConfig | null;
  envTarget?: string;
  localDbPath: string;
  localPort?: number;
  apply: boolean;
  checkSecrets?: boolean;
  run?: DeployRun;
  pollAttempts?: number;
  pollDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<string> {
  const { kind, target, remoteDir, healthPort } = resolveDeployTarget(deployConfig, envTarget);
  const databases = discoverLocalDatabases(localDbPath);
  const secretKeys = await discoverRequiredSecretKeys(moduleRoots, deployConfig?.modules);

  const sshTransport = sshTransportFor(target);
  const sshArgs = (command: string): string[] => sshArgsFor(target, command);
  const restartCmd = buildRemoteRestartCommand(remoteDir);
  const promoteCmd = buildRemotePromoteCommand();
  const verifyCmd = buildRemoteVerifyCommand(remoteDir);
  const localBackupUrl = `http://127.0.0.1:${localPort}/trpc/backup.run`;
  const sourceRelPaths = ['hub.db', ...databases.modules.map((mod) => mod.relPath)];

  let secretStatuses: SecretKeyStatus[] | undefined;
  if (!apply && checkSecrets && secretKeys.length > 0) {
    secretStatuses = await checkRemoteSecretKeys({ run, target, remoteDir, keys: secretKeys });
  }

  const secretLines =
    secretKeys.length === 0
      ? ['  (none)']
      : secretStatuses
        ? secretStatuses.map((item) => `  - ${item.key}: ${item.present ? 'present' : 'missing'}`)
        : secretKeys.map((key) => `  - ${key} (pass --check-secrets to query server)`);

  const lines = [
    apply ? 'Apply server migrate' : 'Preview: no files or processes changed',
    `Target: ${target.destination} (port ${target.port}, kind ${kind})`,
    `Local DB dir: ${dirname(localDbPath)}`,
    'Sources:',
    ...sourceRelPaths.map((relPath) => `  - ${relPath}`),
    'Target paths:',
    `  - ${target.destination}:.local/state/hub/restore-pending.partial/`,
    `  - ${target.destination}:.local/state/hub/restore-pending/`,
    `  - ${target.destination}:.local/state/hub/last-migrate-manifest.json`,
    'Secret config keys (names only):',
    ...secretLines,
    'Commands:',
    `  1. Trigger local backup: curl -fsS --max-time 60 -X POST -H "Content-Type: application/json" -d "{}" ${localBackupUrl}`,
    '  2. Stop PC unit: systemctl --user stop hub.service',
    '  3. Snapshot local databases via SQLite backup into temp dir with manifest.json',
    `  4. Ship snapshot: rsync -az --delete -e "${sshTransport}" <stageDir>/ ${target.destination}:.local/state/hub/restore-pending.partial/`,
    '  5. Promote restore-pending and save last-migrate-manifest.json over ssh',
    `  6. Restart remote Hub ($HOME/${remoteDir}) via $HOME/.local/state/hub/hub.pid`,
    `  7. Poll remote /trpc/health on port ${healthPort} with host.token`,
    '  8. Run read-only remote database verification against last-migrate-manifest.json',
  ];

  if (!apply) {
    return lines.join('\n');
  }

  await execOrThrow(
    run,
    'curl',
    ['-fsS', '--max-time', '60', '-X', 'POST', '-H', 'Content-Type: application/json', '-d', '{}', localBackupUrl],
    'local backup.run',
  ).then((res) => {
    parseLocalBackupResult(res.stdout);
  });

  await execOrThrow(run, 'systemctl', ['--user', 'stop', 'hub.service'], 'stop local hub.service');

  const currentDbs = discoverLocalDatabases(localDbPath);
  const stageDir = mkdtempSync(join(tmpdir(), 'hub-migrate-'));
  let manifest: ReplicaManifest;
  try {
    const opened: DatabaseSync[] = [];
    try {
      const coreDb = openReadOnlySnapshotSource(currentDbs.corePath);
      opened.push(coreDb);
      const backupService = createBackup({ dbPath: currentDbs.corePath, core: coreDb });
      for (const mod of currentDbs.modules) {
        const modDb = openReadOnlySnapshotSource(mod.path);
        opened.push(modDb);
        backupService.add(mod.name, modDb);
      }
      const snapshot = await snapshotDatabaseSources({
        list: backupService.sources(),
        destDir: stageDir,
      });
      manifest = snapshot.manifest;
    } finally {
      for (const db of opened) {
        db.close();
      }
    }
    writeFileSync(join(stageDir, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });

    await execOrThrow(
      run,
      'rsync',
      [
        '-az',
        '--delete',
        '-e',
        sshTransport,
        `${stageDir}/`,
        `${target.destination}:.local/state/hub/restore-pending.partial/`,
      ],
      'rsync restore-pending.partial',
    );
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  await execOrThrow(run, 'ssh', sshArgs(promoteCmd), 'ssh promote restore-pending');
  await execOrThrow(run, 'ssh', sshArgs(restartCmd), 'ssh restart hub');

  let healthAttempt: number;
  try {
    healthAttempt = await pollRemoteHealth({ run, target, healthPort, pollAttempts, pollDelayMs, sleep });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}\n\n${FAILBACK_STEPS}`, { cause: error });
  }

  try {
    await execOrThrow(run, 'ssh', sshArgs(verifyCmd), 'ssh verify migrated databases');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}\n\n${FAILBACK_STEPS}`, { cause: error });
  }

  return [
    ...lines,
    `Snapshot: ${manifest.files.length} database(s)`,
    `Health: OK on attempt ${healthAttempt}`,
    `Verified: ${manifest.files.length} database(s) match manifest`,
  ].join('\n');
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    process.stdout.write(
      'Usage: pnpm server:migrate [--apply] [--check-secrets]\n' +
        'Without --apply, previews sources, target paths, commands, and secret key names.\n' +
        'Pass --check-secrets in preview mode to report present/missing secret keys on the server.\n' +
        'Override target with HUB_SERVER=user@host:port.\n',
    );
    return;
  }

  const allowed = new Set(['--apply', '--check-secrets']);
  if (args.some((arg) => !allowed.has(arg))) {
    process.stderr.write('Unknown option. Use --help.\n');
    process.exitCode = 1;
    return;
  }

  const apply = args.includes('--apply');
  const checkSecrets = args.includes('--check-secrets');
  if (apply && checkSecrets) {
    process.stderr.write('--check-secrets is only valid in preview mode (without --apply).\n');
    process.exitCode = 1;
    return;
  }

  try {
    const repo = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
    const configPath = resolveConfigFile(repo, process.env, homedir());
    const rawConfig: unknown = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
    const deployConfig = parseDeployConfig(rawConfig);
    const localPort = Number(process.env.HUB_PORT ?? 4180);
    const output = await runServerMigrate({
      moduleRoots: defaultModuleRoots,
      deployConfig,
      envTarget: process.env.HUB_SERVER,
      localDbPath: defaultDbPath(),
      localPort,
      apply,
      checkSecrets,
    });
    process.stdout.write(`${output}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Server migrate failed'}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli();
}
