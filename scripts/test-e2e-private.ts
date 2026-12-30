import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  combineHashes,
  hashDirectory,
  hasPassStamp,
  hubPrivateRuntimeHash,
  stampsPath,
  writePassStamp,
} from './verify-stamp.ts';
import { defaultModuleRoots } from '../apps/server/src/core/discovery.ts';

const root = resolve(import.meta.dirname, '..');
export const distDir = (name: string) => join(root, 'apps/web/node_modules/.e2e-dist', name);
export const buildArgs = (name: string) => [
  '--filter',
  '@hub/web',
  'exec',
  'vite',
  'build',
  '--outDir',
  distDir(name),
  '--emptyOutDir',
];

/** Every test in a random order; the same `HUB_E2E_SEED` gives the same order again. */
export const orderArgs = (seed = process.env.HUB_E2E_SEED) =>
  seed ? ['--fully-parallel', '--workers=1', `--shuffle=${seed}`] : [];

export function findPrivateE2eFolders(roots: string | readonly string[]) {
  const list = typeof roots === 'string' ? [roots] : roots;
  const seen = new Map<string, string>();
  for (const root of list) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const e2ePath = join(root, entry.name, 'e2e');
      if (entry.isDirectory() && existsSync(e2ePath) && !seen.has(entry.name)) seen.set(entry.name, e2ePath);
    }
  }
  return [...seen.entries()].map(([name, path]) => ({ name, path })).toSorted((a, b) => a.name.localeCompare(b.name));
}

export function privateE2eStampKey(name: string, skipVisual: boolean) {
  return `e2e:private-${name}${skipVisual ? ':novisual' : ''}`;
}

export function privateE2eInputHash(moduleDir: string, skipVisual: boolean, cwd = process.cwd()) {
  return combineHashes(hubPrivateRuntimeHash(cwd), hashDirectory(moduleDir), skipVisual ? 'novisual' : 'visual');
}

function isFileLists(value: unknown): value is string[][] {
  return (
    Array.isArray(value) &&
    value.every((row) => Array.isArray(row) && row.length > 0 && row.every((name) => typeof name === 'string'))
  );
}

/**
 * A module's spec files as parallel jobs. Specs of one job share a fake server, so `e2e/shards.json` names the files of
 * each job by hand instead of balancing them; every file it does not name runs in one more job, so none is skipped.
 */
export function privateShards(folder: string): string[][] {
  const path = join(folder, 'shards.json');
  const files = readdirSync(folder)
    .filter((name) => name.endsWith('.spec.ts'))
    .toSorted();
  if (!existsSync(path)) return [files];
  const named: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isFileLists(named)) throw new Error(`e2e: ${path} is not a list of non-empty file-name lists`);
  const listed = named.flat();
  const wrong = listed.find((name, i) => !files.includes(name) || listed.indexOf(name) !== i);
  if (wrong) throw new Error(`e2e: ${path} names ${wrong}, which is missing or repeated`);
  const rest = files.filter((name) => !listed.includes(name));
  return rest.length ? [...named, rest] : named;
}

/** `files` runs only those specs and leaves the stamp to the caller, which knows when the whole module passed. */
export function runPrivateE2e(folder: string, files: string[] = []) {
  const update = process.env.HUB_E2E_UPDATE;
  const cache = process.env.HUB_MODULES_ROOT === undefined && !update && files.length === 0;
  const skipVisual = process.env.HUB_E2E_SKIP_VISUAL === '1';
  const moduleDir = dirname(folder);
  const key = privateE2eStampKey(basename(moduleDir), skipVisual);
  const stamps = cache ? stampsPath() : undefined;
  const startHash = cache ? privateE2eInputHash(moduleDir, skipVisual) : undefined;
  if (stamps && startHash && hasPassStamp(stamps, key, startHash)) {
    process.stdout.write(`e2e: private-${basename(moduleDir)} skipped (cached)\n`);
    return 0;
  }
  // Run by hand, outside the queue: the same production build, or a pass here would stand for one never seen there.
  let dist = process.env.HUB_E2E_DIST;
  if (!dist) {
    const name = `by-hand-${basename(moduleDir)}`;
    dist = distDir(name);
    const build = spawnSync('pnpm', buildArgs(name), {
      stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, HUB_MODULES_ROOT: join(folder, 'root'), HUB_EXAMPLE_MODULES: '0' },
    });
    if (build.status !== 0) return build.status ?? 1;
  }
  const run = spawnSync(
    'pnpm',
    [
      '--filter',
      '@hub/e2e',
      'e2e',
      '--project=private',
      // The queue reads the report for its test count and failed names; a run by hand keeps the plain list.
      ...(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE ? ['--reporter=list,json'] : []),
      ...(update ? [`--update-snapshots=${update}`] : []),
      ...orderArgs(),
      ...files.map((name) => `/e2e/${name}`),
    ],
    {
      stdio: 'inherit',
      env: { ...process.env, HUB_E2E_PRIVATE: folder, HUB_E2E_DIST: dist },
    },
  );
  const code = run.status ?? 1;
  if (code === 0 && stamps && startHash) {
    if (privateE2eInputHash(moduleDir, skipVisual) === startHash) writePassStamp(stamps, key, startHash);
    else process.stderr.write(`e2e: private-${basename(moduleDir)} inputs changed; stamp not written\n`);
  }
  return code;
}

if (import.meta.main) {
  const custom = process.env.HUB_E2E_PRIVATE;
  if (custom) {
    process.exitCode = runPrivateE2e(custom, process.env.HUB_E2E_PRIVATE_FILES?.split(',') ?? []);
  } else {
    const roots = process.env.HUB_MODULES_ROOT ? [process.env.HUB_MODULES_ROOT] : defaultModuleRoots;
    const targets = findPrivateE2eFolders(roots);
    const chosen = process.argv[2];
    if (chosen) {
      const match = targets.find((t) => t.name === chosen);
      if (!match) {
        process.stderr.write(`test:e2e:private: module "${chosen}" has no e2e/ folder\n`);
        process.exitCode = 1;
      } else {
        process.exitCode = runPrivateE2e(match.path);
      }
    } else if (targets.length === 0) {
      process.stdout.write('test:e2e:private: no private e2e folders found; skipping.\n');
      process.exitCode = 0;
    } else {
      for (const target of targets) {
        const code = runPrivateE2e(target.path);
        if (code !== 0) {
          process.exitCode = code;
          break;
        }
      }
    }
  }
}
