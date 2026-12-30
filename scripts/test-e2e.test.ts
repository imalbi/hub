import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  acquireLock,
  balance,
  fileStats,
  listedFiles,
  planJobs,
  publicParts,
  resolveWorkers,
  runQueue,
  runVariants,
  failedTests,
  variantStampKey,
  type Variant,
  type Job,
  WORKERS,
  variants,
} from './test-e2e.ts';

import { orderArgs } from './test-e2e-private.ts';
import { readPassStamps, writePassStamp } from './verify-stamp.ts';

const job = (label: string): Job => ({ label, command: 'x', args: [], env: {} });
const tick = () => new Promise<void>((done) => setImmediate(done));

void test('custom discovery roots preserve isolated public and example fixture roots', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-e2e-roots-'));
  const previous = process.env.HUB_MODULES_ROOT;
  process.env.HUB_MODULES_ROOT = dir;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.HUB_MODULES_ROOT;
    else process.env.HUB_MODULES_ROOT = previous;
  });
  const all = variants();
  assert.equal(all.length, 2);
  assert.equal(all[0]?.moduleRoot, '/tmp/hub-e2e-no-modules');
  assert.ok(all[1]?.moduleRoot.endsWith('/modules.example'));
});

void test('the queue starts jobs in order, never more than the slots at once, and a free slot takes the next job', async () => {
  const started: string[] = [];
  let live = 0;
  let peak = 0;
  const code = await runQueue(['a', 'b', 'c', 'd', 'e', 'f'].map(job), 4, async (j) => {
    started.push(j.label);
    peak = Math.max(peak, ++live);
    await tick();
    await tick();
    live -= 1;
    return 0;
  });
  assert.equal(code, 0);
  assert.equal(peak, 4);
  assert.deepEqual(started, ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.ok(WORKERS <= 5, 'never more than the 5 processes the owner approved');
});

void test('a failing job does not stop the others, and the exit code is 1', async () => {
  const finished: string[] = [];
  const code = await runQueue(['a', 'b', 'c', 'd'].map(job), 2, async (j) => {
    await tick();
    finished.push(j.label);
    return j.label === 'a' ? 1 : 0;
  });
  assert.equal(code, 1);
  assert.deepEqual(finished, ['a', 'b', 'c', 'd']);
});

void test('balance puts the heaviest file in the lightest bin', () => {
  const bins = balance(
    [
      { file: 'a', weight: 10 },
      { file: 'b', weight: 9 },
      { file: 'c', weight: 5 },
      { file: 'd', weight: 5 },
      { file: 'e', weight: 1 },
    ],
    2,
  );
  assert.deepEqual(
    bins.map((bin) => bin.weight),
    [15, 15],
  );
});

void test('fileStats sums tests and durations per file, nested describes included', () => {
  const stats = fileStats({
    suites: [
      {
        file: 'x.spec.ts',
        specs: [{ tests: [{ results: [{ duration: 100 }] }] }],
        suites: [{ specs: [{ tests: [{ results: [{ duration: 50 }, { duration: 25 }] }] }] }],
      },
    ],
  });
  assert.deepEqual(stats.get('x.spec.ts'), { tests: 2, ms: 175 });
});

void test('the lock waits for a live holder, says so once, and takes over a stale one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lock-test-'));
  const path = join(dir, 'lock');
  try {
    const release = await acquireLock(path);
    let waits = 0;
    let told = 0;
    const second = acquireLock(path, {
      alive: () => true,
      onWait: () => (told += 1),
      sleep: async () => {
        waits += 1;
        if (waits === 3) release();
      },
    });
    const releaseSecond = await second;
    assert.equal(told, 1);
    assert.equal(waits, 3);
    releaseSecond();

    writeFileSync(path, JSON.stringify({ pid: 999999999 }));
    const taken = await acquireLock(path, { alive: () => false });
    taken();
    writeFileSync(path, 'not json');
    (await acquireLock(path, { alive: () => true }))();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('resolveWorkers clamps valid integers to 1..WORKERS and falls back to WORKERS otherwise', () => {
  const configured = process.env.HUB_E2E_WORKERS;
  try {
    delete process.env.HUB_E2E_WORKERS;
    assert.equal(resolveWorkers(undefined), WORKERS);
    process.env.HUB_E2E_WORKERS = '3';
    assert.equal(resolveWorkers(), 3);
  } finally {
    if (configured === undefined) delete process.env.HUB_E2E_WORKERS;
    else process.env.HUB_E2E_WORKERS = configured;
  }
  assert.equal(resolveWorkers('2'), 2);
  assert.equal(resolveWorkers('0'), 1);
  assert.equal(resolveWorkers('99'), WORKERS);
  assert.equal(resolveWorkers('2x'), WORKERS);
});

void test('cached variants skip builds and Playwright; uncached variants run both and record passes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-e2e-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.HUB_VERIFY_NO_CACHE;
  const previousRoot = process.env.HUB_MODULES_ROOT;
  delete process.env.HUB_MODULES_ROOT;
  process.env.HUB_VERIFY_NO_CACHE = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.HUB_VERIFY_NO_CACHE;
    else process.env.HUB_VERIFY_NO_CACHE = previous;
    if (previousRoot === undefined) delete process.env.HUB_MODULES_ROOT;
    else process.env.HUB_MODULES_ROOT = previousRoot;
  });
  const stamps = join(dir, 'passes');
  const durations = join(dir, 'durations');
  const all: Variant[] = [
    { name: 'public', moduleRoot: dir, examples: false, shards: 3 },
    { name: 'example', moduleRoot: dir, examples: true, shards: 2 },
  ];
  const seen: string[] = [];
  const options = {
    stamps,
    inputHash: () => 'same',
    runJob: async (j: Job) => {
      seen.push(j.label);
      return 0;
    },
    jobsFor: (variants: Variant[]) => ({ jobs: variants.map((v) => job(v.name)), reportOf: {} }),
  };
  for (const v of all) writePassStamp(stamps, variantStampKey(v, false), 'same');
  assert.equal(await runVariants(all, dir, durations, options), 0);
  assert.deepEqual(seen, []);
  writePassStamp(stamps, 'e2e:public', 'old');
  assert.equal(await runVariants(all, dir, durations, options), 0);
  assert.deepEqual(seen, ['build public', 'public']);
  assert.equal(readPassStamps(stamps)['e2e:public'], 'same');
});

void test('failed or drifting e2e runs never write pass stamps; custom roots bypass caching', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-e2e-drift-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stamps = join(dir, 'passes');
  const all: Variant[] = [{ name: 'public', moduleRoot: dir, examples: false, shards: 1 }];
  let hash = 'start';
  let failed = false;
  const options = {
    stamps,
    inputHash: () => hash,
    runJob: async (j: Job) => {
      if (j.label === 'public') hash = 'end';
      return failed ? 1 : 0;
    },
    jobsFor: () => ({ jobs: [job('public')], reportOf: {} }),
  };
  assert.equal(await runVariants(all, dir, join(dir, 'durations'), options), 0);
  assert.deepEqual(readPassStamps(stamps), {});
  failed = true;
  assert.equal(await runVariants(all, dir, join(dir, 'durations'), options), 1);
  assert.deepEqual(readPassStamps(stamps), {});
  const previous = process.env.HUB_MODULES_ROOT;
  process.env.HUB_MODULES_ROOT = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.HUB_MODULES_ROOT;
    else process.env.HUB_MODULES_ROOT = previous;
  });
  failed = false;
  options.inputHash = () => {
    throw new Error('fixture runs must not hash');
  };
  assert.equal(await runVariants(all, dir, join(dir, 'durations'), options), 0);
  assert.deepEqual(readPassStamps(stamps), {});
});

void test('measured jobs start longest first, unknown jobs keep their order, and successful times are recorded', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-e2e-order-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const durations = join(dir, 'durations');
  writeFileSync(durations, JSON.stringify({ 'job:public slow': 445, 'job:public fast': 26, 'public:x.spec.ts': 10 }));
  const seen: string[] = [];
  const code = await runVariants([{ name: 'public', moduleRoot: dir, examples: false, shards: 1 }], dir, durations, {
    stamps: join(dir, 'passes'),
    inputHash: () => 'order-test',
    jobsFor: () => ({
      jobs: ['fast', 'unknown-a', 'slow', 'unknown-b'].map((name) => job(`public ${name}`)),
      reportOf: {},
    }),
    runJob: async (entry) => {
      if (!entry.label.startsWith('build ')) seen.push(entry.label);
      return 0;
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(seen, ['public slow', 'public fast', 'public unknown-a', 'public unknown-b']);
  const saved = JSON.parse(readFileSync(durations, 'utf8'));
  assert.equal(saved['public:x.spec.ts'], 10);
  for (const label of seen) assert.equal(typeof saved[`job:${label}`], 'number');
});

void test('a listing that failed or came back empty is an error, never an empty suite', () => {
  // What Playwright writes when one spec has a duplicate title: exit 1 and no file at all.
  const broken = { suites: [], errors: [{ message: 'Error: duplicate test title "b"' }] };
  assert.throws(() => listedFiles('public', 1, broken), /could not list the specs of public.*duplicate test title/s);
  assert.throws(() => listedFiles('public', 0, { suites: [] }), /could not list the specs of public/);
  const good = {
    suites: [{ file: 'pair.setup.ts' }, { file: 'a.spec.ts', specs: [{ title: 'a', tests: [{ results: [] }] }] }],
  };
  assert.deepEqual(
    listedFiles('public', 0, good).map(([file]) => file),
    ['a.spec.ts'],
  );
});

void test('a variant with no job fails the run and gets no stamp', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-e2e-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stamps = join(dir, 'passes');
  const all: Variant[] = [
    { name: 'public', moduleRoot: dir, examples: false, shards: 3 },
    { name: 'example', moduleRoot: dir, examples: true, shards: 1 },
  ];
  const seen: string[] = [];
  const code = await runVariants(all, dir, join(dir, 'durations'), {
    stamps,
    inputHash: () => 'same',
    runJob: async (j) => {
      if (!j.label.startsWith('build ')) seen.push(j.label);
      return 0;
    },
    jobsFor: () => ({ jobs: [job('example 1/1')], reportOf: {} }),
  });
  assert.equal(code, 1);
  assert.deepEqual(seen, []);
  assert.deepEqual(readPassStamps(stamps), {});
});

void test('a red job keeps the stamps of the variants whose jobs all passed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-e2e-partial-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stamps = join(dir, 'passes');
  const all: Variant[] = ['public', 'example', 'private-a', 'private-b'].map((name) => ({
    name,
    moduleRoot: dir,
    examples: false,
    shards: 1,
  }));
  const labels = ['public 1/1', 'example 1/2', 'example 2/2', 'private-b 1/2', 'private-a', 'private-b 2/2'];
  const code = await runVariants(all, dir, join(dir, 'durations'), {
    stamps,
    inputHash: () => 'same',
    runJob: async (j) => (j.label === 'example 1/2' ? 1 : 0),
    jobsFor: () => ({ jobs: labels.map(job), reportOf: {} }),
  });
  assert.equal(code, 1);
  assert.deepEqual(readPassStamps(stamps), {
    'e2e:public': 'same',
    'e2e:private-a': 'same',
    'e2e:private-b': 'same',
  });
});

void test('failedTests names the failed tests, nested describes included', () => {
  const entry = (title: string, status: string) => ({ title, tests: [{ status, results: [] }] });
  const report = {
    suites: [
      {
        file: 'a.spec.ts',
        specs: [entry('steady', 'expected'), entry('broken', 'unexpected')],
        suites: [{ specs: [entry('inner', 'expected'), entry('red', 'unexpected')] }],
      },
    ],
  };
  assert.deepEqual(failedTests(report), ['a.spec.ts: broken', 'a.spec.ts: red']);
});

void test('the run ends by counting its tests and naming every red', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-e2e-summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = join(dir, 'public-1.json');
  const spec = (title: string, status: string) => ({ title, tests: [{ status, results: [{ duration: 5 }] }] });
  writeFileSync(
    report,
    JSON.stringify({
      suites: [
        {
          file: 'a.spec.ts',
          specs: [spec('steady', 'expected'), spec('broken', 'unexpected')],
        },
      ],
    }),
  );
  const write = t.mock.method(process.stdout, 'write', () => true);
  await runVariants([{ name: 'public', moduleRoot: dir, examples: false, shards: 1 }], dir, join(dir, 'durations'), {
    stamps: join(dir, 'passes'),
    inputHash: () => 'same',
    runJob: async ({ command }) => (command === 'x' ? 1 : 0),
    jobsFor: () => ({ jobs: [job('public 1/1'), job('public dev')], reportOf: { 'public 1/1': report } }),
  });
  const printed = write.mock.calls.map((call) => String(call.arguments[0])).join('');
  write.mock.restore();
  assert.match(printed, /e2e: 2 tests ran, 2 failed\n/);
  assert.match(printed, /e2e: failed: public 1\/1 a\.spec\.ts: broken\n/);
  assert.match(printed, /e2e: failed: public dev \(no failed test: read its log\)\n/);
});

void test('private jobs write a report too, one file per job', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-e2e-private-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['a.spec.ts', 'b.spec.ts']) writeFileSync(join(dir, name), '');
  writeFileSync(join(dir, 'shards.json'), JSON.stringify([['a.spec.ts']]));
  const v: Variant = { name: 'private-x', moduleRoot: dir, examples: false, shards: 1, privateFolder: dir };
  const { jobs, reportOf } = planJobs([v], dir, {});
  assert.deepEqual(Object.keys(reportOf).toSorted(), ['private-x 1/2', 'private-x 2/2']);
  assert.equal(new Set(Object.values(reportOf)).size, 2);
  for (const j of jobs) assert.equal(j.env.PLAYWRIGHT_JSON_OUTPUT_FILE, reportOf[j.label]);
  // On the production build like the public ones: the dev server mounts effects twice, which hid a real focus bug.
  for (const j of jobs) assert.match(j.env.HUB_E2E_DIST ?? '', /private-x$/);
});

void test('screenshot specs get their own jobs, ahead of the others, and no file is lost', () => {
  const files = ['a.visual.spec.ts', 'b.spec.ts', 'c.spec.ts', 'd.visual.spec.ts'].map((file) => ({ file, weight: 1 }));
  const parts = publicParts(files, 2, (file) => file.includes('visual'));
  assert.deepEqual(
    parts.map(({ kind, first, files: own }) => [kind, first, own]),
    [
      ['pictures', true, ['a.visual.spec.ts', 'd.visual.spec.ts']],
      ['rest', false, ['b.spec.ts']],
      ['rest', false, ['c.spec.ts']],
    ],
  );
});

void test('screenshots and edited modules start before longer jobs; an unchanged module does not', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-e2e-first-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['calm', 'edited']) {
    mkdirSync(join(dir, name, 'e2e'), { recursive: true });
    writeFileSync(join(dir, name, 'server.ts'), 'before');
  }
  const durations = join(dir, 'durations');
  writeFileSync(durations, JSON.stringify({ 'job:public rest': 445, 'job:private-calm': 100 }));
  const all: Variant[] = [
    { name: 'public', moduleRoot: dir, examples: false, shards: 1 },
    ...['calm', 'edited'].map((name) => ({
      name: `private-${name}`,
      moduleRoot: dir,
      examples: false,
      shards: 1,
      privateFolder: join(dir, name, 'e2e'),
    })),
  ];
  let seen: string[] = [];
  let round = 0;
  const go = async () => {
    seen = [];
    round += 1;
    return runVariants(all, dir, durations, {
      stamps: join(dir, 'passes'),
      inputHash: () => `round ${round}`,
      jobsFor: () => ({
        jobs: [
          job('public rest'),
          job('private-calm'),
          job('private-edited'),
          { ...job('public pictures'), first: true },
        ],
        reportOf: {},
      }),
      runJob: async (entry) => {
        if (!entry.label.startsWith('build ')) seen.push(entry.label);
        return 0;
      },
    });
  };
  assert.equal(await go(), 0);
  writeFileSync(durations, JSON.stringify({ 'job:public rest': 445, 'job:private-calm': 100 }));
  writeFileSync(join(dir, 'edited', 'server.ts'), 'after');
  assert.equal(await go(), 0);
  assert.deepEqual(seen.slice(0, 2).toSorted(), ['private-edited', 'public pictures']);
  assert.deepEqual(seen.slice(2), ['public rest', 'private-calm']);
});

void test('a seed gives every job the same random order; without one a run by hand keeps the file order', () => {
  assert.deepEqual(orderArgs('77'), ['--fully-parallel', '--workers=1', '--shuffle=77']);
  assert.deepEqual(orderArgs(''), []);
});
