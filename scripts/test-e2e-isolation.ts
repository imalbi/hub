import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLock, resolveWorkers, runQueue, type Job } from './test-e2e.ts';
import { findPrivateE2eFolders } from './test-e2e-private.ts';
import { defaultModuleRoots } from '../apps/server/src/core/discovery.ts';

// Do the tests of a module (or of the public suite) need each other? Three random orders, every test twice in a row,
// and every test alone, all with no retry. A test that fails only here relies on what a neighbour left.

const ORDERS = 3;

/** The lines of `playwright test --list`, which are also what `--test-list` reads: the pairing setup, then the tests. */
export function listedTests(output: string) {
  const lines = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^\[[\w-]+\] › /.test(line));
  return {
    setup: lines.filter((line) => line.startsWith('[setup]')),
    tests: lines.filter((line) => !line.startsWith('[setup]')),
  };
}

/** Tests that ran or were skipped on purpose. A test list that matches nothing exits 0, so the exit code is not enough. */
export function ranTests(output: string) {
  return [...output.matchAll(/^\s+(\d+) (?:passed|skipped)/gm)].reduce((sum, [, count]) => sum + Number(count), 0);
}

type Check = Job & { expected: number };

function run(check: Check, folder: string): Promise<string | undefined> {
  const log = join(folder, `${check.label}.log`);
  const fd = openSync(log, 'w');
  return new Promise((done) => {
    const child = spawn(check.command, check.args, {
      stdio: ['ignore', fd, fd],
      env: { ...process.env, ...check.env },
    });
    child.on('error', (error) => done(`${check.label}: ${error.message}`));
    child.on('exit', (code) => {
      const ran = ranTests(readFileSync(log, 'utf8'));
      const ok = code === 0 && ran === check.expected;
      process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${check.label}\n`);
      done(ok ? undefined : `${check.label}: exit ${code}, ${ran} of ${check.expected} tests passed, ${log}`);
    });
  });
}

async function main(name: string, filters: string[]) {
  const folder = findPrivateE2eFolders(defaultModuleRoots).find((entry) => entry.name === name)?.path;
  if (!folder && name !== 'public') throw new Error(`No module "${name}" with an e2e/ folder`);
  const env: Record<string, string> = folder ? { HUB_E2E_PRIVATE: folder } : {};
  const projects = folder ? ['--project=private'] : ['--project=deck', '--project=desk'];
  const playwright = ['--filter', '@hub/e2e', 'exec', 'playwright', 'test', ...projects];

  const list = spawnSync('pnpm', [...playwright, '--list', ...filters], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  const { setup, tests } = listedTests(list.stdout);
  if (list.status !== 0 || tests.length === 0) throw new Error(`No tests listed\n${list.stdout}${list.stderr}`);

  const out = mkdtempSync(join(tmpdir(), 'hub-e2e-isolation-'));
  const check = (label: string, expected: number, args: string[]): Check => ({
    label,
    expected: setup.length + expected,
    command: 'pnpm',
    // Every Playwright process empties its output folder at the start, so each one has its own.
    args: [...playwright, '--retries=0', '--reporter=list', `--output=${join(out, 'results', label)}`, ...args],
    env,
  });
  const checks = Array.from({ length: ORDERS }, () => randomInt(1, 1_000_000)).map((seed) =>
    check(`order-${seed}`, tests.length, ['--fully-parallel', '--workers=1', `--shuffle=${seed}`, ...filters]),
  );
  checks.push(check('twice', tests.length * 2, ['--repeat-each=2', ...filters]));
  const names = new Map<string, string>();
  mkdirSync(join(out, 'lists'));
  for (const [index, line] of tests.entries()) {
    const label = `alone-${index + 1}`;
    const file = join(out, 'lists', `${label}.txt`);
    writeFileSync(file, [...setup, line].join('\n'));
    names.set(label, line);
    checks.push(check(label, 1, [`--test-list=${file}`]));
  }

  // The common git dir, so a run in a worktree and a verify in the main folder never add up past the process cap.
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  const release = await acquireLock(join(git.stdout.trim(), 'hub-e2e-lock'), {
    onWait: (pid) => process.stdout.write(`e2e: another run (pid ${pid}) holds the lock, waiting for it\n`),
  });
  const failures: string[] = [];
  const byLabel = new Map(checks.map((entry) => [entry.label, entry]));
  // Always 0: one test that needs a neighbour must not hide the others.
  const runJob = async ({ label }: Job) => {
    const entry = byLabel.get(label);
    const failure = entry && (await run(entry, out));
    if (failure) failures.push([failure, names.get(label)].filter(Boolean).join('\n    '));
    return 0;
  };
  process.stdout.write(`${name}: ${tests.length} tests, ${checks.length} runs, logs in ${out}\n`);
  try {
    // The first run warms the Vite cache the others share.
    await runQueue(checks.slice(0, 1), 1, runJob);
    await runQueue(checks.slice(1), resolveWorkers(), runJob);
  } finally {
    release();
  }
  for (const failure of failures) process.stdout.write(`\n${failure}\n`);
  process.stdout.write(`\n${name}: ${checks.length - failures.length} of ${checks.length} runs passed\n`);
  return failures.length === 0 ? 0 : 1;
}

if (import.meta.main) {
  const [name, ...filters] = process.argv.slice(2);
  if (!name) {
    process.stderr.write('Usage: pnpm test:e2e:isolation <module|public> [spec file...]\n');
    process.exitCode = 2;
  } else process.exitCode = await main(name, filters);
}
