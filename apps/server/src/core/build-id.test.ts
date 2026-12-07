import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Run } from './exec.ts';
import { readBuildId } from './build-id.ts';

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-build-id-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

void test('A9b: readBuildId returns trimmed build-id file content without running git', async (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, 'build-id'), '  a1b2c3d4e5f6 \n', 'utf8');

  let calls = 0;
  const run: Run = async () => {
    calls += 1;
    return { code: 0, stdout: 'should-not-run\n', stderr: '' };
  };

  const buildId = await readBuildId(dir, run);
  assert.equal(buildId, 'a1b2c3d4e5f6');
  assert.equal(calls, 0);
});

void test('A9b: readBuildId falls back to git rev-parse when build-id file is missing', async (t) => {
  const dir = makeTempDir(t);

  let seenBin = '';
  let seenArgs: string[] = [];
  const run: Run = async (bin, args) => {
    seenBin = bin;
    seenArgs = args;
    return { code: 0, stdout: 'deadbeef1234\n', stderr: '' };
  };

  const buildId = await readBuildId(dir, run);
  assert.equal(buildId, 'deadbeef1234');
  assert.equal(seenBin, 'git');
  assert.deepEqual(seenArgs, ['rev-parse', '--short=12', 'HEAD']);
});

void test('A9b: readBuildId returns unknown when git exits non-zero or file is empty', async (t) => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, 'build-id'), '   \n', 'utf8');

  const failingRun: Run = async () => ({ code: 128, stdout: '', stderr: 'not a git repository' });
  const buildId = await readBuildId(dir, failingRun);
  assert.equal(buildId, 'unknown');

  const emptyDir = makeTempDir(t);
  assert.equal(await readBuildId(emptyDir, failingRun), 'unknown');
});
