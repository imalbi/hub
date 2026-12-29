import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  combineHashes,
  hashDirectory,
  hasPassStamp,
  hubE2eTreeHash,
  readPassStamps,
  stampsPath,
  writePassStamp,
} from './verify-stamp.ts';
import { findPrivateE2eFolders, privateE2eInputHash, privateE2eStampKey, privateShards } from './test-e2e-private.ts';
import { defaultModuleRoots } from '../apps/server/src/core/discovery.ts';

// Each e2e process owns a fake desktop, two free ports and a temp folder (`apps/e2e/tests/hosts.ts`), so running the
// suite as N shards in parallel is N independent runs: no worker shares audio, media, pairing or a scheme file.
// Five processes at once (4 until 2026-12-22) is the owner's approved hard cap; each process still runs one Playwright worker.
export const WORKERS = 5;

/** Caps concurrent e2e processes via `HUB_E2E_WORKERS` (clamped to `1..WORKERS`) for constrained CI runners. */
export function resolveWorkers(raw = process.env.HUB_E2E_WORKERS): number {
  if (!raw || !/^\d+$/.test(raw.trim())) return WORKERS;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Math.min(WORKERS, Math.max(1, parsed));
}

export interface Job {
  label: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Likely to fail (screenshots): it starts before the others, so its red shows early. */
  first?: boolean;
}

/** Runs every job in order with at most `slots` at once: one run finds all the reds. Exit code 1 if any job failed. */
export async function runQueue(jobs: Job[], slots: number, runJob: (job: Job) => Promise<number>) {
  let next = 0;
  let failed = false;
  async function slot() {
    while (next < jobs.length) {
      const job = jobs[next++];
      if (job && (await runJob(job)) !== 0) failed = true;
    }
  }
  await Promise.all(Array.from({ length: Math.min(slots, jobs.length) }, slot));
  return failed ? 1 : 0;
}

/** Longest-processing-time-first: the heaviest file goes to the lightest bin. Bins come back heaviest first. */
export function balance(files: { file: string; weight: number }[], bins: number) {
  const out = Array.from({ length: bins }, () => ({ files: [] as string[], weight: 0 }));
  for (const item of files.toSorted((a, b) => b.weight - a.weight)) {
    const lightest = out.reduce((min, bin) => (bin.weight < min.weight ? bin : min));
    lightest.files.push(item.file);
    lightest.weight += item.weight;
  }
  return out.filter((bin) => bin.files.length > 0).toSorted((a, b) => b.weight - a.weight);
}

interface ReportSuite {
  file?: string;
  suites?: ReportSuite[];
  specs?: { title?: string; tests: { status?: string; results: { duration: number }[] }[] }[];
}

interface Report {
  suites?: ReportSuite[];
  errors?: { message?: string }[];
}

/** Per spec file: test count and total duration in ms, from a Playwright JSON report (`--list` gives 0 ms). */
export function fileStats(report: Report) {
  const stats = new Map<string, { tests: number; ms: number }>();
  function walk(suite: ReportSuite, file: string) {
    const entry = stats.get(file) ?? { tests: 0, ms: 0 };
    for (const spec of suite.specs ?? [])
      for (const test of spec.tests) {
        entry.tests += 1;
        entry.ms += test.results.reduce((sum, r) => sum + r.duration, 0);
      }
    stats.set(file, entry);
    for (const child of suite.suites ?? []) walk(child, file);
  }
  for (const suite of report.suites ?? []) if (suite.file) walk(suite, suite.file);
  return stats;
}

/** `<file>: <title>` of every test that ended `flaky` (it passed on its retry) or `unexpected` (it failed). */
export function testsWithStatus(report: Report, status: 'flaky' | 'unexpected') {
  const names: string[] = [];
  function walk(suite: ReportSuite, file: string) {
    for (const spec of suite.specs ?? [])
      if (spec.tests.some((test) => test.status === status)) names.push(`${file}: ${spec.title ?? ''}`);
    for (const child of suite.suites ?? []) walk(child, file);
  }
  for (const suite of report.suites ?? []) if (suite.file) walk(suite, suite.file);
  return names;
}

/**
 * A lock between sessions: the file holds the owner's pid; one whose pid is gone is taken over.
 * shortcut: two takers of the same stale lock can race between the read and the rm, rare enough for a dev machine.
 */
export async function acquireLock(
  path: string,
  options: {
    alive?: (pid: number) => boolean;
    sleep?: (ms: number) => Promise<void>;
    onWait?: (pid: number) => void;
  } = {},
) {
  const alive =
    options.alive ??
    ((pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return error instanceof Error && 'code' in error && error.code === 'EPERM';
      }
    });
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let told = false;
  for (;;) {
    try {
      writeFileSync(path, JSON.stringify({ pid: process.pid, started: new Date().toISOString() }), { flag: 'wx' });
      return () => rmSync(path, { force: true });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
    const holder = readHolder(path);
    if (holder === undefined || !alive(holder)) {
      rmSync(path, { force: true });
      continue;
    }
    if (!told) options.onWait?.(holder);
    told = true;
    await sleep(2000);
  }
}

function readHolder(path: string) {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return typeof parsed === 'object' && parsed !== null && 'pid' in parsed && typeof parsed.pid === 'number'
      ? parsed.pid
      : undefined;
  } catch {
    return undefined;
  }
}

// One production build per variant (`vite build` bakes the module root and the example flag), served by `vite preview`
// per process: the dev server transformed hundreds of modules on every page load and made the suite about 3x slower.
export interface Variant {
  name: string;
  moduleRoot: string;
  examples: boolean;
  shards: number;
  /** Set for a private module: its e2e folder, run by `scripts/test-e2e-private.ts`. */
  privateFolder?: string;
}

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const distDir = (name: string) => join(root, 'apps/web/node_modules/.e2e-dist', name);
// `pnpm test:e2e:update` sets it: the same parallel queue rewrites baselines (each job owns different spec files) and stamps nothing.
export const updateMode = () => process.env.HUB_E2E_UPDATE;
const playwright = ['--filter', '@hub/e2e', 'e2e', ...(updateMode() ? [`--update-snapshots=${updateMode()}`] : [])];

// Reserve dev-only jobs for specs with a reproduced production incompatibility.
const devServerSpecs: string[] = [];

export function variants(): Variant[] {
  const override = process.env.HUB_MODULES_ROOT;
  const list: Variant[] = [
    { name: 'public', moduleRoot: '/tmp/hub-e2e-no-modules', examples: false, shards: 3 },
    { name: 'example', moduleRoot: join(root, 'modules.example'), examples: true, shards: 2 },
  ];
  const privateRoots = override ? [override] : defaultModuleRoots;
  for (const folder of findPrivateE2eFolders(privateRoots))
    list.push({
      name: `private-${folder.name}`,
      moduleRoot: join(folder.path, 'root'),
      examples: false,
      shards: 1,
      privateFolder: folder.path,
    });
  return list;
}

const variantEnv = (v: Variant) => ({
  HUB_MODULES_ROOT: v.moduleRoot,
  HUB_EXAMPLE_MODULES: v.examples ? '1' : '0',
});

const served = (v: Variant): Record<string, string> => (v.privateFolder ? {} : { HUB_E2E_DIST: distDir(v.name) });

const buildJob = (v: Variant): Job => ({
  label: `build ${v.name}`,
  command: 'pnpm',
  args: ['--filter', '@hub/web', 'exec', 'vite', 'build', '--outDir', distDir(v.name), '--emptyOutDir'],
  // The dev server these tests used to run on had the flag off (`playwright.config.ts` pins it): modules.example already
  // arrives through the module-root glob, so the second glob would register every example twice.
  env: { ...variantEnv(v), HUB_EXAMPLE_MODULES: '0' },
});

const gitPath = (name: string) =>
  resolve(root, spawnSync('git', ['rev-parse', '--git-path', name], { cwd: root, encoding: 'utf8' }).stdout.trim());

/** Last seconds per `<variant>:<file>` and `job:<label>`; weights partitions and queue order. Absent on a first run. */
function readDurations(path: string): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return typeof parsed === 'object' && parsed !== null ? Object.fromEntries(Object.entries(parsed)) : {};
  } catch {
    return {};
  }
}

function readReport(file: string): Report {
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  return typeof parsed === 'object' && parsed !== null ? parsed : {};
}

/** One spec that fails to load empties Playwright's whole list: that must stop the run, not turn it into zero jobs. */
export function listedFiles(name: string, status: number | null, report: Report) {
  const files = [...fileStats(report)].filter(([file]) => !file.endsWith('.setup.ts'));
  if (status !== 0 || !files.length)
    throw new Error(
      [`e2e: could not list the specs of ${name}`, ...(report.errors ?? []).map((e) => e.message ?? '')].join('\n'),
    );
  return files;
}

function listFiles(v: Variant, reports: string) {
  const out = join(reports, `list-${v.name}.json`);
  const { status } = spawnSync('pnpm', [...playwright, '--list', '--reporter=json'], {
    env: { ...process.env, ...variantEnv(v), HUB_E2E_DIST: distDir(v.name), PLAYWRIGHT_JSON_OUTPUT_FILE: out },
    stdio: 'ignore',
  });
  return listedFiles(v.name, status, existsSync(out) ? readReport(out) : {});
}

const takesPictures = (file: string) =>
  readFileSync(join(root, 'apps/e2e/tests', file), 'utf8').includes('toHaveScreenshot');

/** Specs with screenshots get their own jobs, queued first: an intended look change with an old baseline is the usual red. */
export function publicParts(
  files: { file: string; weight: number }[],
  shards: number,
  isPicture: (file: string) => boolean = takesPictures,
) {
  const pictures = files.filter(({ file }) => isPicture(file));
  const rest = files.filter(({ file }) => !isPicture(file));
  return [
    ...balance(pictures, Math.max(1, shards - 1)).map((bin) => ({ ...bin, kind: 'pictures', first: true })),
    ...balance(rest, shards).map((bin) => ({ ...bin, kind: 'rest', first: false })),
  ];
}

export function planJobs(all: Variant[], reports: string, durations: Record<string, number>) {
  const jobs: Job[] = [];
  const reportOf: Record<string, string> = {};
  for (const v of all) {
    const env = { ...variantEnv(v), ...served(v) };
    if (v.privateFolder) {
      // Keep private jobs first until measured job times are available.
      const shards = privateShards(v.privateFolder);
      for (const [i, files] of shards.entries()) {
        const label = shards.length > 1 ? `${v.name} ${i + 1}/${shards.length}` : v.name;
        const report = join(reports, `${v.name}-${i + 1}.json`);
        reportOf[label] = report;
        jobs.unshift({
          label,
          command: 'node',
          args: ['scripts/test-e2e-private.ts'],
          env: {
            ...env,
            HUB_E2E_PRIVATE: v.privateFolder,
            PLAYWRIGHT_JSON_OUTPUT_FILE: report,
            ...(shards.length > 1 ? { HUB_E2E_PRIVATE_FILES: files.join(',') } : {}),
          },
        });
      }
      continue;
    }
    const listed = listFiles(v, reports);
    const files = listed.filter(([file]) => !devServerSpecs.includes(file));
    const onDev = devServerSpecs.filter((spec) => listed.some(([file]) => file === spec));
    if (onDev.length)
      jobs.unshift({
        label: `${v.name} dev`,
        command: 'pnpm',
        args: [...playwright, ...onDev.map((f) => `tests/${f}`)],
        env: { ...variantEnv(v) },
      });
    // shortcut: a file with no recorded time weighs 2 s a test; the next run records the real one.
    const weighted = files.map(([file, { tests }]) => ({ file, weight: durations[`${v.name}:${file}`] ?? tests * 2 }));
    publicParts(weighted, v.shards).forEach((bin, i, bins) => {
      const label = `${v.name} ${bin.kind} ${i + 1}/${bins.length}`;
      const report = join(reports, `${v.name}-${i + 1}.json`);
      reportOf[label] = report;
      jobs.push({
        label,
        command: 'pnpm',
        args: [...playwright, '--reporter=list,json', ...bin.files.map((f) => `tests/${f}`)],
        env: { ...env, PLAYWRIGHT_JSON_OUTPUT_FILE: report },
        first: bin.first,
      });
    });
  }
  return { jobs, reportOf };
}

const running = new Set<number>();

function run(job: Job, quiet = false) {
  return new Promise<number>((resolveRun) => {
    // Its own process group, so a signal to the runner reaches pnpm, Playwright, Vite and the fake server.
    const child = spawn(job.command, job.args, {
      // Its own failure pictures: Playwright empties the folder it writes to, and a later job would delete an earlier red's.
      env: { ...process.env, HUB_E2E_ARTIFACTS: job.label.replace(/\W+/g, '-'), ...job.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    if (child.pid) running.add(child.pid);
    const lines: [NodeJS.WriteStream, string][] = [];
    for (const [stream, out] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr],
    ] as const) {
      let rest = '';
      const emit = (line: string) => (quiet ? lines.push([out, line]) : out.write(`[${job.label}] ${line}\n`));
      stream.on('data', (chunk: Buffer) => {
        const parts = (rest + chunk.toString()).split('\n');
        rest = parts.pop() ?? '';
        parts.forEach(emit);
      });
      stream.on('end', () => rest && emit(rest));
    }
    child.on('close', (code) => {
      if (child.pid) running.delete(child.pid);
      const result = code ?? 1;
      if (quiet && result !== 0) for (const [out, line] of lines) out.write(`[${job.label}] ${line}\n`);
      resolveRun(result);
    });
  });
}

function recordDurations(path: string, reportOf: Record<string, string>, elapsed: Record<string, number>) {
  const durations = { ...readDurations(path), ...elapsed };
  for (const [label, report] of Object.entries(reportOf)) {
    if (!existsSync(report)) continue;
    const variant = label.split(' ')[0];
    for (const [file, { ms }] of fileStats(readReport(report)))
      if (!file.endsWith('.setup.ts')) durations[`${variant}:${file}`] = ms / 1000;
  }
  writeFileSync(path, JSON.stringify(durations));
}

/** Closes the run with how many tests really ran, which ones needed a retry and every red. */
function printSummary(reportOf: Record<string, string>, redJobs: string[]) {
  let tests = 0;
  const flaky: string[] = [];
  const failed: string[] = [];
  for (const [label, path] of Object.entries(reportOf)) {
    if (!existsSync(path)) continue;
    const report = readReport(path);
    for (const { tests: count } of fileStats(report).values()) tests += count;
    for (const name of testsWithStatus(report, 'flaky')) flaky.push(`${label} ${name}`);
    for (const name of testsWithStatus(report, 'unexpected')) failed.push(`${label} ${name}`);
  }
  // A job can fail without a failed test (a server that did not start, no report): its name still has to show.
  for (const label of redJobs)
    if (!failed.some((name) => name.startsWith(`${label} `))) failed.push(`${label} (no failed test: read its log)`);
  process.stdout.write(`e2e: ${tests} tests ran, ${flaky.length} flaky, ${failed.length} failed\n`);
  for (const name of flaky) process.stdout.write(`e2e: flaky: ${name}\n`);
  for (const name of failed) process.stdout.write(`e2e: failed: ${name}\n`);
}

/** Labels are `<variant>` or `<variant> <part>`, so the first word says whose job it is. */
const jobsOf = (v: Variant, jobs: Job[]) => jobs.filter((job) => job.label.split(' ')[0] === v.name);

export function variantStampKey(v: Variant, skipVisual: boolean) {
  return v.privateFolder
    ? privateE2eStampKey(v.name.slice('private-'.length), skipVisual)
    : `e2e:${v.name}${skipVisual ? ':novisual' : ''}`;
}

/** The module's own files at its last pass, apart from Hub's: a difference means the module itself was edited. */
const moduleStampKey = (v: Variant) => `module:${v.name}`;

export function variantInputHash(v: Variant, skipVisual: boolean) {
  return v.privateFolder
    ? privateE2eInputHash(dirname(v.privateFolder), skipVisual)
    : combineHashes(hubE2eTreeHash(), skipVisual ? 'novisual' : 'visual');
}

export async function runVariants(
  variants: Variant[],
  reports: string,
  durationsPath: string,
  options: {
    stamps?: string;
    inputHash?: typeof variantInputHash;
    runJob?: typeof run;
    jobsFor?: typeof planJobs;
  } = {},
) {
  const cache = process.env.HUB_MODULES_ROOT === undefined && !updateMode();
  const stamps = cache ? (options.stamps ?? stampsPath()) : undefined;
  const skipVisual = process.env.HUB_E2E_SKIP_VISUAL === '1';
  const inputHash = options.inputHash ?? variantInputHash;
  const runJob = options.runJob ?? run;
  const starts = new Map<Variant, string>();
  const all = variants.filter((v) => {
    if (!stamps) return true;
    const hash = inputHash(v, skipVisual);
    starts.set(v, hash);
    if (!hasPassStamp(stamps, variantStampKey(v, skipVisual), hash)) return true;
    process.stdout.write(`e2e: ${v.name} skipped (cached)\n`);
    return false;
  });
  if (!all.length) return 0;
  const builds = await Promise.all(all.filter((v) => !v.privateFolder).map((v) => runJob(buildJob(v), true)));
  if (builds.some((code) => code !== 0)) return 1;
  const durations = readDurations(durationsPath);
  const planned = (options.jobsFor ?? planJobs)(all, reports, durations);
  const { reportOf } = planned;
  const lastPasses = stamps ? readPassStamps(stamps) : {};
  const moduleHashes = new Map(
    all.flatMap((v) => (stamps && v.privateFolder ? [[v.name, hashDirectory(dirname(v.privateFolder))]] : [])),
  );
  const edited = all.filter(
    (v) => moduleHashes.has(v.name) && lastPasses[moduleStampKey(v)] !== moduleHashes.get(v.name),
  );
  const likelyRed = new Set([
    ...planned.jobs.filter((job) => job.first),
    ...edited.flatMap((v) => jobsOf(v, planned.jobs)),
  ]);
  // Likely failures first; then long jobs, to avoid leaving a long tail while the other slots are idle.
  const jobs = planned.jobs.toSorted(
    (a, b) =>
      Number(likelyRed.has(b)) - Number(likelyRed.has(a)) ||
      (durations[`job:${b.label}`] ?? 0) - (durations[`job:${a.label}`] ?? 0),
  );
  const empty = all.filter((v) => !jobsOf(v, jobs).length);
  if (empty.length) {
    process.stderr.write(`e2e: no job for ${empty.map((v) => v.name).join(', ')}; nothing would be tested\n`);
    return 1;
  }
  const passed = new Set<Job>();
  const elapsed: Record<string, number> = {};
  const workers = resolveWorkers();
  process.stdout.write(`e2e: ${jobs.length} jobs, ${workers} slots: ${jobs.map((j) => j.label).join(', ')}\n`);
  const started = Date.now();
  const code = await runQueue(jobs, workers, async (job) => {
    const t = Date.now();
    const result = await runJob(job);
    if (result === 0) {
      passed.add(job);
      elapsed[`job:${job.label}`] = (Date.now() - t) / 1000;
    }
    process.stdout.write(`e2e: ${job.label} exit ${result} after ${Math.round((Date.now() - t) / 1000)}s\n`);
    return result;
  });
  process.stdout.write(`e2e: queue done in ${Math.round((Date.now() - started) / 1000)}s\n`);
  recordDurations(durationsPath, reportOf, elapsed);
  printSummary(
    reportOf,
    jobs.filter((job) => !passed.has(job)).map((job) => job.label),
  );
  if (stamps) {
    // A red job costs only its own variant the stamp: the others are not run again.
    for (const v of all.filter((entry) => jobsOf(entry, jobs).every((job) => passed.has(job)))) {
      const startHash = starts.get(v);
      if (startHash && inputHash(v, skipVisual) === startHash) {
        writePassStamp(stamps, variantStampKey(v, skipVisual), startHash);
        const moduleHash = moduleHashes.get(v.name);
        if (moduleHash) writePassStamp(stamps, moduleStampKey(v), moduleHash);
      } else process.stderr.write(`e2e: ${v.name} inputs changed; stamp not written\n`);
    }
  }
  return code;
}

let releaseLock = () => {};

async function main() {
  const reports = mkdtempSync(join(tmpdir(), 'hub-e2e-reports-'));
  releaseLock = await acquireLock(gitPath('hub-e2e-lock'), {
    onWait: (pid) => process.stdout.write(`e2e: another run (pid ${pid}) holds the lock, waiting for it\n`),
  });
  const durationsPath = gitPath('hub-e2e-durations.json');
  try {
    rmSync(join(root, 'apps/e2e/test-results'), { recursive: true, force: true });
    return await runVariants(variants(), reports, durationsPath);
  } finally {
    releaseLock();
    rmSync(reports, { recursive: true, force: true });
  }
}

const finish = (code: number) => {
  // Under `scripts/verify.ts` the outer runner writes the one EXIT line.
  if (!process.env.HUB_VERIFY) process.stdout.write(`EXIT ${code}\n`);
  process.exit(code);
};

if (import.meta.main) {
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
      releaseLock();
      for (const pid of running) {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          // already gone
        }
      }
      finish(signal === 'SIGINT' ? 130 : 143);
    });
  main().then(finish, (error: unknown) => {
    process.stderr.write(`${String(error)}\n`);
    finish(1);
  });
}
