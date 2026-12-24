import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export type DeployRunResult = { stdout: string; stderr: string; code: number };
export type DeployRunOptions = { cwd?: string; timeoutMs?: number };
export type DeployRun = (bin: string, args: string[], options?: DeployRunOptions) => Promise<DeployRunResult>;

export type TargetKind = 'termux';

export type DeployConfig = {
  kind: TargetKind;
  target: string;
  remoteDir: string;
  modules?: string[];
  healthPort: number;
};

export type ParsedTarget = {
  user: string;
  host: string;
  port: number;
  destination: string;
};

export type DiscoveredModule = {
  name: string;
  rootName: string;
  localPath: string;
  hasServer: boolean;
  hasUi: boolean;
};

export type ResolvedDeployTarget = {
  kind: TargetKind;
  profile: (typeof TARGET_PROFILES)[TargetKind];
  target: ParsedTarget;
  remoteDir: string;
  healthPort: number;
};

const TARGET_PROFILES = {
  termux: {
    defaultPort: 8022,
    bootScriptRemotePath: '.termux/boot/start.sh',
    supervisorRemotePath: '.local/state/hub/hub-run.sh',
  },
} as const;

// Copying or removing the whole folder on a phone takes longer than any other step.
const FOLDER_TIMEOUT_MS = 600_000;

const MODULE_NAME = /^[a-z][a-z\d-]{0,39}$/;
const TARGET_PATTERN = /^([A-Za-z0-9._-]+)@([A-Za-z0-9._-]+|\[[0-9A-Fa-f:]+\])(?::(\d{1,5}))?$/;
const REMOTE_DIR_PATTERN = /^[A-Za-z0-9._/-]+$/;
// The hash of the lockfile last installed lives inside node_modules and is written only when the install succeeds. The
// lockfile itself says nothing: rsync copies it before the install, so after a failed one it would look up to date.
const installedLock = (dir: string) => `"${dir}/node_modules/.hub-installed-lock"`;
const readInstalled = (dir: string) => `(cat ${installedLock(dir)} 2>/dev/null || true)`;
const recorded = (dir: string, install: string) =>
  `rm -f ${installedLock(dir)} && ${install} && sha256sum < "${dir}/pnpm-lock.yaml" > ${installedLock(dir)}`;

const MODULE_RSYNC_EXCLUDES = [
  '--exclude=node_modules',
  '--exclude=.git',
  '--exclude=*.db*',
  '--exclude=*.local.*',
  '--exclude=paths.local.json',
  '--exclude=e2e',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRemoteDir(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.includes('..') ||
    // The deploy renames and removes this folder, so it cannot be the home itself.
    trimmed.split('/').includes('.') ||
    !REMOTE_DIR_PATTERN.test(trimmed)
  ) {
    throw new Error(`Invalid deploy.remoteDir: ${raw}`);
  }
  return trimmed;
}

export function resolveConfigFile(
  repo: string,
  env: NodeJS.ProcessEnv = process.env,
  home = env['HOME'] ?? '',
): string {
  if (env.HUB_CONFIG !== undefined) return env.HUB_CONFIG;
  const xdgConfig =
    env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config');
  const xdgPath = join(xdgConfig, 'hub/config.json');
  return existsSync(xdgPath) ? xdgPath : join(repo, 'config.local.json');
}

export function parseDeployConfig(rawJson: unknown): DeployConfig | null {
  if (!isRecord(rawJson) || rawJson.deploy === undefined) return null;
  const deploy = rawJson.deploy;
  if (!isRecord(deploy)) throw new Error('Invalid deploy section in config');

  const rawKind = deploy.kind ?? 'termux';
  if (rawKind !== 'termux') throw new Error(`Unsupported deploy.kind: ${JSON.stringify(rawKind)}`);

  if (typeof deploy.target !== 'string' || !deploy.target.trim()) {
    throw new Error('Invalid deploy.target in config');
  }
  const remoteDir = validateRemoteDir(typeof deploy.remoteDir === 'string' ? deploy.remoteDir : 'hub');
  if (deploy.remoteDir !== undefined && typeof deploy.remoteDir !== 'string') {
    throw new Error('Invalid deploy.remoteDir in config');
  }

  let modules: string[] | undefined;
  if (deploy.modules !== undefined) {
    if (
      !Array.isArray(deploy.modules) ||
      deploy.modules.some((item) => typeof item !== 'string' || !MODULE_NAME.test(item))
    ) {
      throw new Error('Invalid deploy.modules list in config');
    }
    modules = [...new Set(deploy.modules)];
  }

  const rawPort = deploy.healthPort ?? 4180;
  if (typeof rawPort !== 'number' || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    throw new Error('Invalid deploy.healthPort in config');
  }

  return {
    kind: rawKind,
    target: deploy.target.trim(),
    remoteDir,
    ...(modules !== undefined ? { modules } : {}),
    healthPort: rawPort,
  };
}

export function parseTarget(raw: string, defaultPort: number): ParsedTarget {
  const trimmed = raw.trim();
  const match = TARGET_PATTERN.exec(trimmed);
  if (!match) throw new Error(`Invalid deploy target: ${raw || '<empty>'}`);
  const user = match[1];
  const host = match[2];
  const portText = match[3];
  if (!user || !host || user.startsWith('-') || host.startsWith('-')) {
    throw new Error(`Invalid deploy target: ${raw}`);
  }
  const port = portText === undefined ? defaultPort : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid deploy target port: ${raw}`);
  }
  return { user, host, port, destination: `${user}@${host}` };
}

export function resolveDeployTarget(deployConfig: DeployConfig | null, envTarget?: string): ResolvedDeployTarget {
  const kind: TargetKind = deployConfig?.kind ?? 'termux';
  const profile = TARGET_PROFILES[kind];
  const rawTarget = envTarget?.trim() || deployConfig?.target;
  if (!rawTarget) {
    throw new Error('Missing deploy target: set deploy.target in config or HUB_SERVER=user@host:port');
  }
  const target = parseTarget(rawTarget, profile.defaultPort);
  const remoteDir = validateRemoteDir(deployConfig?.remoteDir ?? 'hub');
  const healthPort = deployConfig?.healthPort ?? 4180;
  return { kind, profile, target, remoteDir, healthPort };
}

export function sshTransportFor(target: ParsedTarget): string {
  return `ssh -p ${target.port} -o BatchMode=yes`;
}

export function sshArgsFor(target: ParsedTarget, command: string): string[] {
  return ['-p', String(target.port), '-o', 'BatchMode=yes', target.destination, command];
}

export function discoverModuleFolders(moduleRoots: readonly string[]): DiscoveredModule[] {
  const seen = new Set<string>();
  const found: DiscoveredModule[] = [];
  for (const root of moduleRoots) {
    if (!existsSync(root)) continue;
    const rootName = basename(root);
    for (const entry of readdirSync(root, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || !MODULE_NAME.test(entry.name) || seen.has(entry.name)) continue;
      seen.add(entry.name);
      const localPath = join(root, entry.name);
      found.push({
        name: entry.name,
        rootName,
        localPath,
        hasServer: existsSync(join(localPath, 'server.ts')),
        hasUi: existsSync(join(localPath, 'ui.tsx')),
      });
    }
  }
  return found;
}

function resolveModules(moduleRoots: readonly string[], configured: readonly string[] | undefined): DiscoveredModule[] {
  const discovered = discoverModuleFolders(moduleRoots);
  const byName = new Map(discovered.map((item) => [item.name, item]));
  if (configured === undefined) {
    return discovered.filter((item) => item.hasServer);
  }
  const chosen: DiscoveredModule[] = [];
  for (const name of configured) {
    if (!MODULE_NAME.test(name)) throw new Error(`Invalid module name in deploy.modules: ${name}`);
    const mod = byName.get(name);
    if (!mod || !mod.hasServer) {
      throw new Error(`Configured deploy module "${name}" was not found with server.ts`);
    }
    chosen.push(mod);
  }
  const chosenSet = new Set(configured);
  const missingUi = discovered.filter((item) => item.hasUi && !chosenSet.has(item.name)).map((item) => item.name);
  if (missingUi.length > 0) {
    throw new Error(
      `Web build includes UI for module(s) [${missingUi.join(', ')}] missing from deploy.modules; add them or rebuild web without those modules`,
    );
  }
  return chosen;
}

function newestMtimeMs(path: string, skipDirs: ReadonlySet<string>, skipDb: boolean): number {
  if (!existsSync(path)) return 0;
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let latest = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
    } else if (skipDb && (entry.name.endsWith('.db') || entry.name.includes('.db-'))) {
      continue;
    }
    const childLatest = newestMtimeMs(join(path, entry.name), skipDirs, skipDb);
    if (childLatest > latest) latest = childLatest;
  }
  return latest;
}

function assertWebDistFresh(repo: string, modules: readonly DiscoveredModule[]): void {
  const distIndex = join(repo, 'apps/web/dist/index.html');
  if (!existsSync(distIndex)) {
    throw new Error('Missing apps/web/dist/index.html; run pnpm --filter @hub/web build before deploying');
  }
  const distMtime = statSync(distIndex).mtimeMs;
  const webSkip = new Set(['node_modules', '.git', 'paraglide']);
  const modSkip = new Set(['node_modules', '.git', 'e2e']);
  const sources: Array<{ label: string; mtime: number }> = [
    { label: 'apps/web/src', mtime: newestMtimeMs(join(repo, 'apps/web/src'), webSkip, false) },
    { label: 'apps/web/messages', mtime: newestMtimeMs(join(repo, 'apps/web/messages'), webSkip, false) },
    { label: 'apps/web/index.html', mtime: newestMtimeMs(join(repo, 'apps/web/index.html'), webSkip, false) },
    { label: 'apps/web/package.json', mtime: newestMtimeMs(join(repo, 'apps/web/package.json'), webSkip, false) },
    { label: 'apps/web/vite.config.ts', mtime: newestMtimeMs(join(repo, 'apps/web/vite.config.ts'), webSkip, false) },
    { label: 'pnpm-lock.yaml', mtime: newestMtimeMs(join(repo, 'pnpm-lock.yaml'), webSkip, false) },
    ...modules.map((mod) => ({
      label: `${mod.rootName}/${mod.name}`,
      mtime: newestMtimeMs(mod.localPath, modSkip, true),
    })),
  ];
  const stale = sources.find((source) => source.mtime > distMtime);
  if (stale) {
    throw new Error(`apps/web/dist is stale compared to ${stale.label}; run pnpm --filter @hub/web build first`);
  }
}

export const defaultDeployRun: DeployRun = (bin, args, { cwd, timeoutMs = 120_000 } = {}) =>
  new Promise((resolve) => {
    execFile(
      bin,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        resolve({ stdout, stderr, code: error ? (typeof error.code === 'number' ? error.code : -1) : 0 });
      },
    );
  });

function renderBootScript(template: string, remoteDir: string): string {
  return template.replaceAll('@REMOTE_DIR@', remoteDir);
}

const STOP_LINES = [
  'set -eu',
  'STATE_DIR="$HOME/.local/state/hub"',
  'PID_FILE="$STATE_DIR/hub.pid"',
  'LOG_FILE="$STATE_DIR/hub.log"',
  'mkdir -p "$STATE_DIR"',
  'if [ -f "$PID_FILE" ]; then',
  '  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"',
  // Tells the running hub-run.sh that this stop is wanted, or it would start Hub again after the kill.
  `  printf '%s\\n' "$OLD_PID" > "$PID_FILE.stop"`,
  '  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then',
  '    kill "$OLD_PID" 2>/dev/null || true',
  '    i=0',
  '    while kill -0 "$OLD_PID" 2>/dev/null && [ "$i" -lt 10 ]; do',
  '      sleep 0.5',
  '      i=$((i + 1))',
  '    done',
  '    if kill -0 "$OLD_PID" 2>/dev/null; then',
  '      kill -9 "$OLD_PID" 2>/dev/null || true',
  '    fi',
  '  fi',
  'fi',
];

function startLines(remoteDir: string): string[] {
  return [
    'SUPERVISOR="$STATE_DIR/hub-run.sh"',
    'if [ -f "$SUPERVISOR" ]; then',
    '  if command -v setsid >/dev/null 2>&1; then',
    `    setsid sh "$SUPERVISOR" "$PID_FILE" node "$HOME/${remoteDir}/apps/server/src/index.ts" < /dev/null >> "$LOG_FILE" 2>&1 &`,
    '  else',
    `    nohup sh "$SUPERVISOR" "$PID_FILE" node "$HOME/${remoteDir}/apps/server/src/index.ts" < /dev/null >> "$LOG_FILE" 2>&1 &`,
    '  fi',
    'else',
    '  if command -v setsid >/dev/null 2>&1; then',
    `    setsid sh -c 'echo "$$" > "$1"; shift; exec "$@"' _ "$PID_FILE" node "$HOME/${remoteDir}/apps/server/src/index.ts" < /dev/null >> "$LOG_FILE" 2>&1 &`,
    '  else',
    `    nohup sh -c 'echo "$$" > "$1"; shift; exec "$@"' _ "$PID_FILE" node "$HOME/${remoteDir}/apps/server/src/index.ts" < /dev/null >> "$LOG_FILE" 2>&1 &`,
    '  fi',
    'fi',
  ];
}

export function buildRemoteRestartCommand(remoteDir: string): string {
  return [...STOP_LINES, ...startLines(remoteDir)].join('\n');
}

// The deploy renames the folder, so it goes on only once the process is really gone.
function buildRemoteStopCommand(): string {
  return [
    ...STOP_LINES,
    'i=0',
    'while [ -n "${OLD_PID:-}" ] && kill -0 "$OLD_PID" 2>/dev/null; do',
    '  [ "$i" -lt 20 ] || { echo "Hub (pid $OLD_PID) is still running" >&2; exit 1; }',
    '  sleep 0.5',
    '  i=$((i + 1))',
    'done',
    // A supervisor waiting after a crash never reads the stop file: without its pid file it gives way.
    'rm -f "$PID_FILE"',
  ].join('\n');
}

function buildRemoteStartCommand(remoteDir: string): string {
  return [
    'set -eu',
    'STATE_DIR="$HOME/.local/state/hub"',
    'PID_FILE="$STATE_DIR/hub.pid"',
    'LOG_FILE="$STATE_DIR/hub.log"',
    'mkdir -p "$STATE_DIR"',
    ...startLines(remoteDir),
  ].join('\n');
}

// `openDatabase` leaves one of these before it migrates a database that has data, the core's or a module's.
const LIST_SNAPSHOTS = [
  'for f in "$HOME/.local/state/hub"/*.pre-migrate-* "$HOME/.local/state/hub/modules"/*.pre-migrate-*; do',
  `  if [ -d "$f" ]; then printf '%s\\n' "$f"; fi`,
  'done',
];

// Three folders: LIVE runs, NEXT is being prepared, PREV is the version before.
function folderLines(remoteDir: string): string[] {
  return ['set -eu', `LIVE="$HOME/${remoteDir}"`, 'NEXT="$LIVE.next"', 'PREV="$LIVE.prev"'];
}

function buildRemoteRecoverCommand(remoteDir: string): string {
  return [...folderLines(remoteDir), 'if [ ! -d "$LIVE" ] && [ -d "$PREV" ]; then mv "$PREV" "$LIVE"; fi'].join('\n');
}

function buildRemotePrepareCommand(remoteDir: string): string {
  return [
    ...folderLines(remoteDir),
    'rm -rf "$NEXT"',
    'if [ -d "$LIVE" ]; then cp -a "$LIVE" "$NEXT"; fi',
    'mkdir -p "$NEXT/apps/server" "$NEXT/apps/web/dist"',
    readInstalled(`$HOME/${remoteDir}.next`),
  ].join('\n');
}

// Files the PC does not have and Hub may rewrite while it runs: taken again once it is stopped.
function buildRemoteLocalFilesCommand(remoteDir: string, into: 'NEXT' | 'PREV'): string {
  const copy = 'set -eu; next=$1; shift; for f; do mkdir -p "$next/${f%/*}"; cp -a "$f" "$next/$f"; done';
  return [
    ...folderLines(remoteDir),
    'if [ -d "$LIVE" ]; then',
    '  cd "$LIVE"',
    `  find . -name node_modules -prune -o ! -type d \\( -name '*.local.*' -o -name paths.local.json \\) -exec sh -c '${copy}' _ "$${into}" {} +`,
    'fi',
  ].join('\n');
}

// Slow on a phone, so it is done while Hub still runs: the stop then covers only copies of small files and renames.
function buildRemoteDropPreviousCommand(remoteDir: string): string {
  return [...folderLines(remoteDir), 'if [ -d "$LIVE" ]; then rm -rf "$PREV"; fi'].join('\n');
}

function buildRemoteSwapCommand(remoteDir: string, supervisorPath: string): string {
  return [
    ...folderLines(remoteDir),
    'if [ -d "$LIVE" ]; then',
    '  mv "$LIVE" "$PREV"',
    'fi',
    'mv "$NEXT" "$LIVE"',
    // The supervisor changes with the folder, so the previous one always matches the previous version.
    `SUPERVISOR="$HOME/${supervisorPath}"`,
    'if [ -f "$SUPERVISOR" ]; then mv "$SUPERVISOR" "$SUPERVISOR.prev"; fi',
    'mv "$SUPERVISOR.next" "$SUPERVISOR"',
    ...LIST_SNAPSHOTS,
  ].join('\n');
}

function buildRemoteHasPreviousCommand(remoteDir: string): string {
  return [...folderLines(remoteDir), 'if [ -d "$LIVE" ] && [ -d "$PREV" ]; then echo yes; else echo no; fi'].join('\n');
}

// The two versions change places, so running it again goes forward. A cut after the first rename leaves no LIVE: the
// boot script and the next deploy then put PREV in place.
function buildRemoteSwapBackCommand(remoteDir: string, supervisorPath: string): string {
  return [
    ...folderLines(remoteDir),
    // `mv` into an existing folder would put LIVE inside it.
    '[ ! -e "$NEXT" ] || { echo "$NEXT is in the way" >&2; exit 1; }',
    'mv "$LIVE" "$NEXT"',
    'mv "$PREV" "$LIVE"',
    'mv "$NEXT" "$PREV"',
    `SUPERVISOR="$HOME/${supervisorPath}"`,
    'if [ -f "$SUPERVISOR.prev" ]; then',
    '  mv "$SUPERVISOR" "$SUPERVISOR.next"',
    '  mv "$SUPERVISOR.prev" "$SUPERVISOR"',
    '  mv "$SUPERVISOR.next" "$SUPERVISOR.prev"',
    'fi',
    'cat "$LIVE/build-id" 2>/dev/null || echo unknown',
  ].join('\n');
}

function buildLoopbackTrpcCommand(healthPort: number, path: string): string {
  // The host secret (plan 185) keeps loopback calls working on a server with `trustLoopback: false`.
  return `curl -fsS --max-time 3 -H "Authorization: Bearer $(cat "$HOME/.local/state/hub/host.token" 2>/dev/null)" http://127.0.0.1:${healthPort}/trpc/${path}`;
}

export function buildRemoteHealthCommand(healthPort: number): string {
  return buildLoopbackTrpcCommand(healthPort, 'health');
}

export function buildRemoteModuleStatesCommand(healthPort: number): string {
  return buildLoopbackTrpcCommand(healthPort, 'settings.modules');
}

export function moduleHasDependencies(mod: Pick<DiscoveredModule, 'name' | 'localPath'>): boolean {
  const pkgPath = join(mod.localPath, 'package.json');
  if (!existsSync(pkgPath)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch {
    throw new Error(`Invalid package.json in module "${mod.name}"`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Invalid package.json in module "${mod.name}"`);
  }
  const hasDeps = isRecord(parsed.dependencies) && Object.keys(parsed.dependencies).length > 0;
  if (hasDeps && !existsSync(join(mod.localPath, 'pnpm-lock.yaml'))) {
    throw new Error(`Module "${mod.name}" declares dependencies in package.json but is missing pnpm-lock.yaml`);
  }
  return hasDeps;
}

export function buildModuleInstallCommand(remoteDir: string, mod: Pick<DiscoveredModule, 'rootName' | 'name'>): string {
  const dir = `$HOME/${remoteDir}/${mod.rootName}/${mod.name}`;
  return recorded(
    dir,
    `pnpm install --dir "${dir}" --prod --ignore-scripts --frozen-lockfile --ignore-workspace --config.confirmModulesPurge=false`,
  );
}

export type RemoteModuleState = {
  name: string;
  kind?: string;
  status: string;
  missingTools?: string[];
};

export function parseRemoteModuleStates(stdout: string): RemoteModuleState[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error('Invalid JSON from remote /trpc/settings.modules');
  }
  if (!isRecord(parsed) || !isRecord(parsed.result) || !Array.isArray(parsed.result.data)) {
    throw new Error('Unexpected response shape from remote /trpc/settings.modules');
  }
  return parsed.result.data.map((entry) => {
    if (!isRecord(entry) || typeof entry.name !== 'string' || typeof entry.status !== 'string') {
      throw new Error('Unexpected module entry in remote /trpc/settings.modules');
    }
    if (entry.kind !== undefined && typeof entry.kind !== 'string') {
      throw new Error('Unexpected module entry in remote /trpc/settings.modules');
    }
    if (
      entry.missingTools !== undefined &&
      (!Array.isArray(entry.missingTools) || entry.missingTools.some((tool) => typeof tool !== 'string'))
    ) {
      throw new Error('Unexpected module entry in remote /trpc/settings.modules');
    }
    return {
      name: entry.name,
      ...(typeof entry.kind === 'string' ? { kind: entry.kind } : {}),
      status: entry.status,
      ...(Array.isArray(entry.missingTools) && entry.missingTools.length > 0
        ? { missingTools: entry.missingTools }
        : {}),
    };
  });
}

export async function checkRemoteModuleStates({
  run,
  target,
  healthPort,
  deployedModules,
}: {
  run: DeployRun;
  target: ParsedTarget;
  healthPort: number;
  deployedModules: readonly Pick<DiscoveredModule, 'name'>[];
}): Promise<string[]> {
  if (deployedModules.length === 0) return [];
  const result = await execOrThrow(
    run,
    'ssh',
    sshArgsFor(target, buildRemoteModuleStatesCommand(healthPort)),
    'ssh check module states',
  );
  const states = parseRemoteModuleStates(result.stdout);
  const deployedNames = new Set(deployedModules.map((mod) => mod.name));
  const failed = states.filter((entry) => deployedNames.has(entry.name) && entry.status === 'failed');
  if (failed.length > 0) {
    throw new Error(`Deployed module(s) failed to load on server: ${failed.map((mod) => mod.name).join(', ')}`);
  }
  return states.flatMap((entry) =>
    entry.status === 'on' && (deployedNames.has(entry.name) || entry.kind === 'public') && entry.missingTools?.length
      ? entry.missingTools.map((tool) => `${entry.name}: missing program ${tool}`)
      : [],
  );
}

export async function execOrThrow(
  run: DeployRun,
  bin: string,
  args: string[],
  label: string,
  options?: DeployRunOptions,
): Promise<DeployRunResult> {
  const result = await run(bin, args, options);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
    throw new Error(`${label} failed: ${detail}`);
  }
  return result;
}

export async function pollRemoteHealth({
  run,
  target,
  healthPort,
  pollAttempts = 10,
  pollDelayMs = 1000,
  sleep = (ms) => delay(ms),
}: {
  run: DeployRun;
  target: ParsedTarget;
  healthPort: number;
  pollAttempts?: number;
  pollDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<number> {
  const healthCmd = buildRemoteHealthCommand(healthPort);
  for (let attempt = 1; attempt <= pollAttempts; attempt++) {
    const health = await run('ssh', sshArgsFor(target, healthCmd));
    if (health.code === 0) return attempt;
    if (attempt < pollAttempts && pollDelayMs > 0) await sleep(pollDelayMs);
  }

  const logResult = await run(
    'ssh',
    sshArgsFor(target, 'tail -n 30 "$HOME/.local/state/hub/hub.log" 2>/dev/null || true'),
  );
  const tail = logResult.stdout.trim() || logResult.stderr.trim() || '(no hub.log output)';
  throw new Error(`Health check failed after ${pollAttempts} attempt(s). Last hub.log lines:\n${tail}`);
}

type RemoteHub = { run: DeployRun; target: ParsedTarget; remoteDir: string; supervisorPath: string };

/** Puts the previous version in place of the running one, with Hub already stopped, and starts it. Returns its build. */
async function startPreviousVersion({ run, target, remoteDir, supervisorPath }: RemoteHub): Promise<string> {
  const ssh = (command: string, label: string) => execOrThrow(run, 'ssh', sshArgsFor(target, command), label);
  let build: string;
  try {
    await ssh(buildRemoteLocalFilesCommand(remoteDir, 'PREV'), 'ssh copy local files');
    build = (await ssh(buildRemoteSwapBackCommand(remoteDir, supervisorPath), 'ssh swap back')).stdout.trim();
  } catch (error) {
    await run('ssh', sshArgsFor(target, buildRemoteRecoverCommand(remoteDir)));
    await run('ssh', sshArgsFor(target, buildRemoteStartCommand(remoteDir)));
    throw error;
  }
  await ssh(buildRemoteStartCommand(remoteDir), 'ssh start hub');
  return build;
}

/** After a deploy that does not answer: goes back unless a database was migrated. Returns what happened, never throws. */
async function goBackAfterFailedHealth(
  hub: RemoteHub,
  snapshotsBefore: readonly string[],
  pollHealth: () => Promise<number>,
): Promise<string> {
  const { run, target, remoteDir } = hub;
  const ssh = (command: string, label: string) => execOrThrow(run, 'ssh', sshArgsFor(target, command), label);
  const startCmd = buildRemoteStartCommand(remoteDir);
  try {
    const previous = await ssh(buildRemoteHasPreviousCommand(remoteDir), 'ssh look for the previous version');
    if (previous.stdout.trim() !== 'yes') return 'There is no previous version to go back to; the new one is in place.';
    // Stopped first: a supervisor retrying after a crash could still migrate after the list is read.
    await ssh(buildRemoteStopCommand(), 'ssh stop hub');
    let snapshots: string[];
    try {
      const list = await ssh(LIST_SNAPSHOTS.join('\n'), 'ssh list snapshots');
      snapshots = list.stdout.split('\n').filter((line) => line !== '' && !snapshotsBefore.includes(line));
    } catch (error) {
      await run('ssh', sshArgsFor(target, startCmd));
      throw error;
    }
    if (snapshots.length > 0) {
      await ssh(startCmd, 'ssh start hub');
      return [
        'This deploy migrated a database, so nothing goes back by itself: the new version is in place, started again.',
        'Copies taken before the migration:',
        ...snapshots.map((path) => `  ${path}/snapshot.db`),
        'To run the previous version on the migrated database: pnpm server:rollback --apply',
      ].join('\n');
    }
    const build = await startPreviousVersion(hub);
    await pollHealth();
    return `Went back to the previous version (${build}), which answers. The one that failed is in $HOME/${remoteDir}.prev.`;
  } catch (error) {
    return `Going back did not finish: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function runServerRollback({
  moduleRoots,
  deployConfig,
  envTarget,
  apply,
  run = defaultDeployRun,
  pollAttempts = 30,
  pollDelayMs = 1000,
  sleep = (ms) => delay(ms),
}: {
  moduleRoots: readonly string[];
  deployConfig: DeployConfig | null;
  envTarget?: string;
  apply: boolean;
  run?: DeployRun;
  pollAttempts?: number;
  pollDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<string> {
  const { profile, target, remoteDir, healthPort } = resolveDeployTarget(deployConfig, envTarget);
  const live = `$HOME/${remoteDir}`;
  const lines = [
    apply ? 'Apply server rollback' : 'Preview: no files or remote processes changed',
    `Target: ${target.destination} (port ${target.port})`,
    'Commands:',
    `  1. Check that ${live}.prev exists, and remove a leftover ${live}.next`,
    '  2. Stop Hub and wait until it is gone',
    `  3. Copy the local files (*.local.*, paths.local.json) into ${live}.prev`,
    `  4. ${live} and ${live}.prev change places, hub-run.sh too; the databases stay as they are`,
    '  5. Start Hub, poll its health and check the modules',
  ];
  if (!apply) return lines.join('\n');

  const ssh = (command: string, label: string, options?: DeployRunOptions) =>
    execOrThrow(run, 'ssh', sshArgsFor(target, command), label, options);
  const previous = await ssh(buildRemoteHasPreviousCommand(remoteDir), 'ssh look for the previous version');
  if (previous.stdout.trim() !== 'yes') {
    throw new Error(`No previous version in ${live}.prev: nothing was stopped or changed`);
  }
  await ssh([...folderLines(remoteDir), 'rm -rf "$NEXT"'].join('\n'), 'ssh remove leftover', {
    timeoutMs: FOLDER_TIMEOUT_MS,
  });
  await ssh(buildRemoteStopCommand(), 'ssh stop hub');
  const build = await startPreviousVersion({
    run,
    target,
    remoteDir,
    supervisorPath: profile.supervisorRemotePath,
  });
  const running = `Running version: ${build}. The other one is in ${live}.prev; the same command goes back to it.`;
  try {
    const attempt = await pollRemoteHealth({ run, target, healthPort, pollAttempts, pollDelayMs, sleep });
    const deployedModules = discoverModuleFolders(moduleRoots);
    const toolWarnings = await checkRemoteModuleStates({ run, target, healthPort, deployedModules });
    return [...lines, `Health: OK on attempt ${attempt}`, 'Modules state: OK', running, ...toolWarnings].join('\n');
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n\n${running}`, { cause: error });
  }
}

export async function runServerDeploy({
  repo,
  moduleRoots,
  bootTemplate,
  supervisorScript = readFileSync(new URL('./phone/hub-run.sh', import.meta.url), 'utf8'),
  deployConfig,
  envTarget,
  apply,
  run = defaultDeployRun,
  // Generous: giving up here undoes the deploy, and the phone can be slow to start.
  pollAttempts = 30,
  pollDelayMs = 1000,
  sleep = (ms) => delay(ms),
}: {
  repo: string;
  moduleRoots: readonly string[];
  bootTemplate: string;
  supervisorScript?: string;
  deployConfig: DeployConfig | null;
  envTarget?: string;
  apply: boolean;
  run?: DeployRun;
  pollAttempts?: number;
  pollDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<string> {
  const { kind, profile, target, remoteDir, healthPort } = resolveDeployTarget(deployConfig, envTarget);
  const modules = resolveModules(moduleRoots, deployConfig?.modules);

  const gitStatus = await execOrThrow(run, 'git', ['status', '--porcelain'], 'git status', { cwd: repo });
  if (gitStatus.stdout.trim() !== '') {
    throw new Error('Refusing deploy from a dirty git tree; commit or stash changes first');
  }

  assertWebDistFresh(repo, modules);

  const sshTransport = sshTransportFor(target);
  const sshArgs = (command: string): string[] => sshArgsFor(target, command);
  // Every workspace member's package.json travels with the lockfile, or the remote frozen install
  // fails on a stale member (apps/web, modules.example/hello: 2026-12-15).
  const memberManifests = ['apps', 'modules.example'].flatMap((parent) =>
    existsSync(join(repo, parent))
      ? readdirSync(join(repo, parent))
          .toSorted()
          .map((name) => `${parent}/${name}/package.json`)
          .filter((file) => existsSync(join(repo, file)))
      : [],
  );
  const rootFiles = ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'tsconfig.base.json', ...memberManifests];
  const moduleSummary = modules.length > 0 ? modules.map((mod) => mod.name).join(', ') : 'none';
  const nextDir = `${remoteDir}.next`;
  const installCmd = recorded(
    `$HOME/${nextDir}`,
    `cd "$HOME/${nextDir}" && pnpm install --prod --frozen-lockfile --ignore-scripts --config.confirmModulesPurge=false`,
  );
  const recoverCmd = buildRemoteRecoverCommand(remoteDir);
  const startCmd = buildRemoteStartCommand(remoteDir);
  const healthCmd = buildRemoteHealthCommand(healthPort);
  const modulesWithDeps = modules.filter((mod) => moduleHasDependencies(mod));
  const moduleInstallCommands = modulesWithDeps.map((mod) => ({
    mod,
    cmd: buildModuleInstallCommand(nextDir, mod),
  }));
  const moduleStatesCmd = buildRemoteModuleStatesCommand(healthPort);

  const commandSteps = [
    `Put $HOME/${remoteDir}.prev back if a cut swap left no $HOME/${remoteDir}`,
    `Copy $HOME/${remoteDir} into $HOME/${nextDir} and check the lockfile sha256 of the last finished install`,
    `Sync server sources, root workspace files, web dist, scripts and module folders into $HOME/${nextDir} via rsync`,
    `If pnpm-lock.yaml changed: ${installCmd}`,
    ...moduleInstallCommands.map(
      ({ mod, cmd }) => `If ${mod.name}/pnpm-lock.yaml changed (or node_modules missing): ${cmd}`,
    ),
    'Push the boot script and the supervisor script (the current supervisor is kept as hub-run.sh.prev)',
    `Remove the older $HOME/${remoteDir}.prev`,
    'Stop Hub via $HOME/.local/state/hub/hub.pid and wait until it is gone',
    `Copy the local files (*.local.*, paths.local.json) into $HOME/${nextDir}`,
    `Swap folders: $HOME/${remoteDir} becomes $HOME/${remoteDir}.prev, $HOME/${nextDir} becomes $HOME/${remoteDir}`,
    'Start Hub (detached setsid/nohup, supervised by hub-run.sh)',
    `Poll ${healthCmd}`,
    'If it never answers and no database was migrated: go back to the previous version',
    ...(modules.length > 0 ? [`Check deployed module states via ${moduleStatesCmd}`] : []),
  ];

  const lines = [
    apply ? 'Apply server deploy' : 'Preview: no files or remote processes changed',
    `Target: ${target.destination} (port ${target.port}, kind ${kind})`,
    `Remote dir: $HOME/${remoteDir}`,
    `Modules: ${moduleSummary}`,
    'Files:',
    `  - apps/server/ -> ${target.destination}:${nextDir}/apps/server/`,
    `  - ${rootFiles.join(', ')}, build-id -> ${target.destination}:${nextDir}/`,
    `  - apps/web/dist/ -> ${target.destination}:${nextDir}/apps/web/dist/`,
    ...modules.map(
      (mod) => `  - ${mod.rootName}/${mod.name}/ -> ${target.destination}:${nextDir}/${mod.rootName}/${mod.name}/`,
    ),
    `  - boot script -> ${target.destination}:${profile.bootScriptRemotePath}`,
    `  - supervisor script -> ${target.destination}:${profile.supervisorRemotePath}`,
    'Commands:',
    ...commandSteps.map((step, index) => `  ${index + 1}. ${step}`),
  ];

  if (!apply) return lines.join('\n');

  const localLockHash = createHash('sha256')
    .update(readFileSync(join(repo, 'pnpm-lock.yaml')))
    .digest('hex');
  await execOrThrow(run, 'ssh', sshArgs(recoverCmd), 'ssh recover');
  const prepResult = await execOrThrow(run, 'ssh', sshArgs(buildRemotePrepareCommand(remoteDir)), 'ssh prepare', {
    timeoutMs: FOLDER_TIMEOUT_MS,
  });
  const remoteLockHash = prepResult.stdout.trim().split(/\s+/)[0] ?? '';

  await execOrThrow(
    run,
    'rsync',
    [
      '-az',
      '--delete',
      '--exclude=node_modules',
      '-e',
      sshTransport,
      `${join(repo, 'apps/server')}/`,
      `${target.destination}:${nextDir}/apps/server/`,
    ],
    'rsync apps/server',
  );
  const buildShaResult = await execOrThrow(run, 'git', ['rev-parse', '--short=12', 'HEAD'], 'git rev-parse', {
    cwd: repo,
  });
  const buildStageDir = mkdtempSync(join(tmpdir(), 'hub-build-id-'));
  try {
    const buildIdPath = join(buildStageDir, 'build-id');
    writeFileSync(buildIdPath, `${buildShaResult.stdout.trim()}\n`, 'utf8');
    await execOrThrow(
      run,
      'rsync',
      [
        '-az',
        '--relative',
        '-e',
        sshTransport,
        // `/./` marks where --relative starts the remote path.
        ...rootFiles.map((file) => `${repo}/./${file}`),
        `${buildStageDir}/./build-id`,
        `${target.destination}:${nextDir}/`,
      ],
      'rsync root files',
    );
  } finally {
    rmSync(buildStageDir, { recursive: true, force: true });
  }
  await execOrThrow(
    run,
    'rsync',
    [
      '-az',
      '--delete',
      '-e',
      sshTransport,
      `${join(repo, 'apps/web/dist')}/`,
      `${target.destination}:${nextDir}/apps/web/dist/`,
    ],
    'rsync apps/web/dist',
  );
  // Repository scripts the server runs over ssh, such as `pnpm pairing:code`.
  await execOrThrow(
    run,
    'rsync',
    [
      '-az',
      '--delete',
      '--exclude=node_modules',
      '-e',
      sshTransport,
      `${join(repo, 'scripts')}/`,
      `${target.destination}:${nextDir}/scripts/`,
    ],
    'rsync scripts',
  );

  const modulesWithDepsSet = new Set(modulesWithDeps.map((mod) => mod.name));
  const remoteModuleLockHashes = new Map<string, string>();
  for (const mod of modules) {
    const remoteModuleDir = `$HOME/${nextDir}/${mod.rootName}/${mod.name}`;
    if (modulesWithDepsSet.has(mod.name)) {
      const modPrep = await execOrThrow(
        run,
        'ssh',
        sshArgs(`mkdir -p "${remoteModuleDir}" && ${readInstalled(remoteModuleDir)}`),
        `ssh mkdir ${mod.name}`,
      );
      remoteModuleLockHashes.set(mod.name, modPrep.stdout.trim().split(/\s+/)[0] ?? '');
    } else {
      await execOrThrow(run, 'ssh', sshArgs(`mkdir -p "${remoteModuleDir}"`), `ssh mkdir ${mod.name}`);
    }
    await execOrThrow(
      run,
      'rsync',
      [
        '-az',
        '--delete',
        ...MODULE_RSYNC_EXCLUDES,
        '-e',
        sshTransport,
        `${mod.localPath}/`,
        `${target.destination}:${nextDir}/${mod.rootName}/${mod.name}/`,
      ],
      `rsync module ${mod.name}`,
    );
  }

  const lockChanged = remoteLockHash !== localLockHash;
  if (lockChanged) {
    await execOrThrow(run, 'ssh', sshArgs(installCmd), 'ssh pnpm install');
  }

  const moduleInstallSummary: string[] = [];
  for (const { mod, cmd } of moduleInstallCommands) {
    const localModLockHash = createHash('sha256')
      .update(readFileSync(join(mod.localPath, 'pnpm-lock.yaml')))
      .digest('hex');
    const remoteModLockHash = remoteModuleLockHashes.get(mod.name) ?? '';
    if (remoteModLockHash !== localModLockHash) {
      await execOrThrow(run, 'ssh', sshArgs(cmd), `ssh pnpm install ${mod.name}`);
      moduleInstallSummary.push(
        `Module install (${mod.name}): ran pnpm install (lockfile changed or node_modules missing)`,
      );
    } else {
      moduleInstallSummary.push(`Module install (${mod.name}): skipped pnpm install (lockfile unchanged)`);
    }
  }

  const stageDir = mkdtempSync(join(tmpdir(), 'hub-deploy-'));
  try {
    const bootPath = join(stageDir, 'boot-start.sh');
    const supervisorPath = join(stageDir, 'hub-run.sh');
    writeFileSync(bootPath, renderBootScript(bootTemplate, remoteDir), { mode: 0o755 });
    writeFileSync(supervisorPath, supervisorScript, { mode: 0o755 });
    await execOrThrow(
      run,
      'ssh',
      sshArgs('mkdir -p "$HOME/.termux/boot" "$HOME/.local/state/hub"'),
      'ssh mkdir .termux/boot',
    );
    await execOrThrow(
      run,
      'rsync',
      ['-az', '--chmod=Fu+rwx', '-e', sshTransport, bootPath, `${target.destination}:${profile.bootScriptRemotePath}`],
      'rsync boot script',
    );
    await execOrThrow(
      run,
      'rsync',
      [
        '-az',
        '--chmod=Fu+rwx',
        '-e',
        sshTransport,
        supervisorPath,
        `${target.destination}:${profile.supervisorRemotePath}.next`,
      ],
      'rsync supervisor script',
    );
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  await execOrThrow(run, 'ssh', sshArgs(buildRemoteDropPreviousCommand(remoteDir)), 'ssh remove previous version', {
    timeoutMs: FOLDER_TIMEOUT_MS,
  });
  await execOrThrow(run, 'ssh', sshArgs(buildRemoteStopCommand()), 'ssh stop hub');
  let snapshotsBefore: string[];
  try {
    await execOrThrow(run, 'ssh', sshArgs(buildRemoteLocalFilesCommand(remoteDir, 'NEXT')), 'ssh copy local files');
    const swapCmd = buildRemoteSwapCommand(remoteDir, profile.supervisorRemotePath);
    snapshotsBefore = (await execOrThrow(run, 'ssh', sshArgs(swapCmd), 'ssh swap')).stdout.split('\n');
  } catch (error) {
    // Hub is stopped: start whatever is in place rather than leave it down. The first error is the one to report.
    await run('ssh', sshArgs(recoverCmd));
    await run('ssh', sshArgs(startCmd));
    throw error;
  }
  await execOrThrow(run, 'ssh', sshArgs(startCmd), 'ssh start hub');

  const pollHealth = () => pollRemoteHealth({ run, target, healthPort, pollAttempts, pollDelayMs, sleep });
  let attempt: number;
  try {
    attempt = await pollHealth();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hub = { run, target, remoteDir, supervisorPath: profile.supervisorRemotePath };
    const outcome = await goBackAfterFailedHealth(hub, snapshotsBefore, pollHealth);
    throw new Error(`${message}\n\n${outcome}`, { cause: error });
  }
  const toolWarnings = await checkRemoteModuleStates({ run, target, healthPort, deployedModules: modules });
  return [
    ...lines,
    lockChanged ? 'Install: ran pnpm install (lockfile changed)' : 'Install: skipped pnpm install (lockfile unchanged)',
    ...moduleInstallSummary,
    `Health: OK on attempt ${attempt}`,
    ...(modules.length > 0 ? [`Modules state: OK (${modules.map((mod) => mod.name).join(', ')})`] : []),
    ...toolWarnings,
  ].join('\n');
}
