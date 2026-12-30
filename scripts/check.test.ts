import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readPassStamps } from './verify-stamp.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-check-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts'));
  mkdirSync(join(dir, 'apps/server/src/core'), { recursive: true });
  mkdirSync(join(dir, 'ignored/module'), { recursive: true });
  mkdirSync(join(dir, 'bin'));
  for (const name of ['check.ts', 'verify-stamp.ts'])
    copyFileSync(new URL(name, import.meta.url), join(dir, 'scripts', name));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\nignored/\nbin/\ncommands\n');
  writeFileSync(join(dir, 'apps/server/src/core/discovery.ts'), "export const defaultModuleRoots = ['ignored'];\n");
  writeFileSync(
    join(dir, 'scripts/check-modules.ts'),
    "export function findModules() { return [{ name: 'module', folder: 'ignored/module' }]; }\n",
  );
  writeFileSync(join(dir, 'ignored/module/server.ts'), 'first');
  const pnpm = join(dir, 'bin/pnpm');
  writeFileSync(
    pnpm,
    '#!/usr/bin/env node\n' +
      `
import { appendFileSync, writeFileSync } from 'node:fs';
const step = process.argv[2];
appendFileSync('commands', step + '\\n');
if (step === 'test' && process.env.DRIFT) writeFileSync('ignored/module/server.ts', 'drift');
if (step === process.env.FAIL_STEP) process.exit(7);
if (step === process.env.HANG_STEP) setInterval(() => {}, 1000);
`,
  );
  chmodSync(pnpm, 0o755);
  const env = Object.fromEntries(
    // `pnpm check` hands its own compile cache down, which hid files the fixture writes in its own folder.
    Object.entries(process.env).filter(([key]) => !/^(?:GIT_|HUB_|NODE_COMPILE_CACHE$)/.test(key)),
  );
  execFileSync('git', ['init', '--quiet'], { cwd: dir, env });
  const run = (extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, ['scripts/check.ts'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HUB_VERIFY_NO_CACHE: '0', ...extra },
    });
  return {
    dir,
    run,
    stamps: join(dir, '.git/hub-pass-stamps.json'),
    commands: () => readFileSync(join(dir, 'commands'), 'utf8').trim().split('\n'),
  };
}

void test('check runs all six gates, reuses green results and invalidates after a module edit', (t) => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  assert.deepEqual(f.commands().toSorted(), ['check:modules', 'format:check', 'guard', 'lint', 'test', 'typecheck']);
  const cached = f.run();
  assert.equal(cached.status, 0);
  assert.match(cached.stdout, /skipped \(cached\)/);
  assert.equal(f.commands().length, 6);
  writeFileSync(join(f.dir, 'ignored/module/server.ts'), 'edited');
  assert.equal(f.run().status, 0);
  assert.equal(f.commands().length, 12);
  assert.equal(f.run({ HUB_VERIFY_NO_CACHE: '1' }).status, 0);
  assert.equal(f.commands().length, 18);
});

void test('check rejects drift and failed gates without stamping', (t) => {
  const f = fixture(t);
  const drift = f.run({ DRIFT: '1' });
  assert.equal(drift.status, 0);
  assert.match(drift.stderr, /inputs changed/);
  assert.deepEqual(readPassStamps(f.stamps), {});
  assert.equal(f.run({ FAIL_STEP: 'typecheck' }).status, 7);
  assert.deepEqual(readPassStamps(f.stamps), {});
  assert.equal(f.commands().filter((step) => step === 'typecheck').length, 2);
  assert.equal(f.commands().filter((step) => step === 'lint').length, 1);
});

void test('custom module roots and staged guards always run the gates without caching', (t) => {
  const f = fixture(t);
  for (const env of [{ HUB_MODULES_ROOT: f.dir }, { HUB_GUARD_STAGED: '1' }]) {
    assert.equal(f.run(env).status, 0);
    assert.equal(f.run(env).status, 0);
    assert.deepEqual(readPassStamps(f.stamps), {});
  }
  assert.equal(f.commands().length, 24);
});

void test('a failed gate stops the one running beside it', (t) => {
  const f = fixture(t);
  const run = f.run({ FAIL_STEP: 'typecheck', HANG_STEP: 'check:modules' });
  assert.equal(run.status, 7);
  assert.match(run.stdout, /check: typecheck exit 7/);
  assert.ok(!f.commands().includes('lint'));
});
