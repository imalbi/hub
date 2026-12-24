import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';

export const DEFAULT_DEMO_CATALOG = 'https://github.com/imalbi/hub-shared';
const MODULE_NAME_RE = /^[a-z][a-z\d-]{0,39}$/;
const RESERVED_NAMES = new Set(['then', 'call', 'apply', '__proto__', 'constructor', 'prototype']);
const COMMAND_TIMEOUT_MS = 120_000;

export type CatalogModuleEntry = {
  name: string;
  path: string;
};

export type PlannedCommand = {
  command: string;
  args: string[];
};

export type PlannedModuleInstall = PlannedCommand & {
  name: string;
};

export type PlannedModuleLink = {
  name: string;
  dir: string;
  serverTarget: string;
  uiTarget: string;
};

export type DemoFullPlan = {
  catalogDir: string;
  clone: PlannedCommand | null;
  refreshHint: string | null;
  installs: PlannedModuleInstall[];
  links: PlannedModuleLink[];
};

export type SkippedDemoModule = {
  name: string;
  reason: string;
};

export type FullDemoResult = {
  modulesRoot: string;
  linkedModules: string[];
  skippedModules: SkippedDemoModule[];
  refreshHint: string | null;
  studyReady: boolean;
};

export function demoCatalogDir(hubRoot: string): string {
  return join(hubRoot, 'modules.demo');
}

export function resolveCatalogUrl(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.HUB_DEMO_CATALOG?.trim();
  return custom ? custom : DEFAULT_DEMO_CATALOG;
}

export function demoRefreshHint(catalogDir: string): string {
  return `Using existing catalog at ${catalogDir}. To refresh it, delete that folder or run: git -C ${catalogDir} pull --ff-only`;
}

function isValidModuleSegment(value: unknown): value is string {
  return typeof value === 'string' && MODULE_NAME_RE.test(value) && !RESERVED_NAMES.has(value);
}

/** Parses and validates module entries from a catalog manifest, skipping unsafe names or paths. */
export function parseCatalogModules(raw: unknown): CatalogModuleEntry[] {
  if (typeof raw !== 'object' || raw === null || !('modules' in raw) || !Array.isArray(raw.modules)) return [];
  const entries: CatalogModuleEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw.modules) {
    if (typeof item !== 'object' || item === null) continue;
    const name: unknown = 'name' in item ? item.name : undefined;
    const path: unknown = 'path' in item ? item.path : undefined;
    if (!isValidModuleSegment(name) || !isValidModuleSegment(path) || seen.has(name)) continue;
    seen.add(name);
    entries.push({ name, path });
  }
  return entries;
}

/** Builds the clone, install and link plan for `pnpm demo --full` without running side effects. */
export function planDemoFull({
  hubRoot,
  modulesRoot,
  catalogUrl,
  catalogExists,
  modules,
}: {
  hubRoot: string;
  modulesRoot: string;
  catalogUrl: string;
  catalogExists: boolean;
  modules: readonly (CatalogModuleEntry & { needsInstall: boolean })[];
}): DemoFullPlan {
  const catalogDir = demoCatalogDir(hubRoot);
  const clone: PlannedCommand | null = catalogExists
    ? null
    : { command: 'git', args: ['clone', '--depth', '1', '--', catalogUrl, catalogDir] };
  const installs: PlannedModuleInstall[] = [];
  const links: PlannedModuleLink[] = [];
  for (const entry of modules) {
    const moduleDir = join(catalogDir, entry.path);
    if (entry.needsInstall) {
      installs.push({
        name: entry.name,
        command: 'pnpm',
        args: ['install', '--dir', moduleDir, '--ignore-scripts', '--frozen-lockfile', '--ignore-workspace'],
      });
    }
    const standIn = join(moduleDir, 'e2e', 'root', entry.name);
    links.push({
      name: entry.name,
      dir: join(modulesRoot, entry.name),
      serverTarget: join(standIn, 'server.ts'),
      uiTarget: join(standIn, 'ui.tsx'),
    });
  }
  return {
    catalogDir,
    clone,
    refreshHint: catalogExists ? demoRefreshHint(catalogDir) : null,
    installs,
    links,
  };
}

function runCommand(command: PlannedCommand): { ok: boolean; reason: string } {
  const result = spawnSync(command.command, command.args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    encoding: 'utf8',
    timeout: COMMAND_TIMEOUT_MS,
  });
  if (result.error) return { ok: false, reason: result.error.message };
  if (result.status !== 0) {
    const firstLine = result.stderr.trim().split('\n')[0] || `exit ${String(result.status)}`;
    return { ok: false, reason: firstLine };
  }
  return { ok: true, reason: '' };
}

/** Clones (when missing), installs owned module packages and links stand-ins into a disposable root. */
export async function prepareFullDemo({
  hubRoot,
  demoRoot,
  env = process.env,
  log = (line: string) => process.stdout.write(`${line}\n`),
}: {
  hubRoot: string;
  demoRoot: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}): Promise<FullDemoResult> {
  const modulesRoot = join(demoRoot, 'modules');
  await mkdir(modulesRoot, { recursive: true });
  const catalogDir = demoCatalogDir(hubRoot);
  const catalogUrl = resolveCatalogUrl(env);
  const catalogExists = existsSync(catalogDir);
  const initialPlan = planDemoFull({ hubRoot, modulesRoot, catalogUrl, catalogExists, modules: [] });
  if (initialPlan.clone) {
    log(`Cloning demo catalog into ${catalogDir}...`);
    const cloned = runCommand(initialPlan.clone);
    if (!cloned.ok) throw new Error(`Failed to clone demo catalog: ${cloned.reason}`);
  } else if (initialPlan.refreshHint) {
    log(initialPlan.refreshHint);
  }

  const manifestPath = join(catalogDir, 'hub-catalog.json');
  const manifestRaw: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
  const catalogModules = parseCatalogModules(manifestRaw).map((entry) => {
    const moduleDir = join(catalogDir, entry.path);
    const needsInstall =
      existsSync(join(moduleDir, 'package.json')) &&
      existsSync(join(moduleDir, 'pnpm-lock.yaml')) &&
      !existsSync(join(moduleDir, 'node_modules'));
    return { ...entry, needsInstall };
  });

  const plan = planDemoFull({ hubRoot, modulesRoot, catalogUrl, catalogExists: true, modules: catalogModules });
  const installByName = new Map(plan.installs.map((item) => [item.name, item]));
  const linkedModules: string[] = [];
  const skippedModules: SkippedDemoModule[] = [];
  let studyReady = false;

  for (const link of plan.links) {
    if (!existsSync(link.serverTarget)) {
      skippedModules.push({ name: link.name, reason: 'missing stand-in server.ts' });
      log(`Skipping demo module ${link.name}: missing stand-in server.ts`);
      continue;
    }
    const install = installByName.get(link.name);
    if (install) {
      log(`Installing packages for demo module ${link.name}...`);
      const installed = runCommand(install);
      if (!installed.ok) {
        skippedModules.push({ name: link.name, reason: installed.reason });
        log(`Skipping demo module ${link.name}: install failed (${installed.reason})`);
        continue;
      }
    }
    // Use real module directories with file symlinks: `discovery.ts` checks `entry.isDirectory()`, which is false for directory symlinks.
    await mkdir(link.dir, { recursive: true });
    await symlink(link.serverTarget, join(link.dir, 'server.ts'));
    if (existsSync(link.uiTarget)) await symlink(link.uiTarget, join(link.dir, 'ui.tsx'));
    linkedModules.push(link.name);
    if (link.name === 'study') {
      const examplePlan = join(catalogDir, 'study', 'fixtures', 'example.json');
      if (existsSync(examplePlan)) {
        const inboxDir = join(demoRoot, 'study', 'in-arrivo');
        await mkdir(inboxDir, { recursive: true });
        await copyFile(examplePlan, join(inboxDir, 'example.json'));
        studyReady = true;
      }
    }
  }

  return { modulesRoot, linkedModules, skippedModules, refreshHint: initialPlan.refreshHint, studyReady };
}

async function postAction(baseUrl: string, action: string, payload: object, fetchImpl: typeof fetch) {
  const response = await fetchImpl(`${baseUrl}/trpc/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`Demo seed failed for ${action}: HTTP ${response.status}`);
}

/** Activates Studio's example plan and sets daily availability so today opens with blocks. */
export async function seedFullDemoStudy(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  await postAction(baseUrl, 'study.rereadInbox', {}, fetchImpl);
  await postAction(baseUrl, 'study.activate', { name: 'example.json' }, fetchImpl);
  // Four hours per day keeps blocks scheduled today even after the demo calendar events subtract their time.
  await postAction(baseUrl, 'study.setMix', { hours: 28, mix: { 'example:a': 60, 'example:b': 40 } }, fetchImpl);
  await postAction(baseUrl, 'study.setAvailability', { weekdays: [0, 1, 2, 3, 4, 5, 6], maxSubjects: 2 }, fetchImpl);
}

/** Collects Lavoro's invented postings, so its first page is not empty. */
export async function seedFullDemoLavoro(baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  await postAction(baseUrl, 'lavoro.raccogli', {}, fetchImpl);
}
