import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const hubRunPath = fileURLToPath(new URL('./phone/hub-run.sh', import.meta.url));

function runHubRun(args: string[], env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('sh', [hubRunPath, ...args], { env, timeout: 15_000, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : -1) : 0,
        stdout,
        stderr,
      });
    });
  });
}

function makeFakeCmd(t: test.TestContext, body: string | ((runsLog: string) => string)) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-run-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scriptPath = join(dir, 'fake-cmd.sh');
  const pidFile = join(dir, 'hub.pid');
  const runsLog = join(dir, 'runs.log');
  const scriptBody = typeof body === 'function' ? body(runsLog) : body;
  writeFileSync(scriptPath, `#!/bin/sh\nset -eu\n${scriptBody}\n`, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return { dir, scriptPath, pidFile, runsLog };
}

void test('hub-run.sh restarts once on exit 75, exits 0 on second run, and writes second child pid', async (t) => {
  const { scriptPath, pidFile, runsLog } = makeFakeCmd(t, (log) =>
    [
      `printf '%s\\n' "$$" >> "${log}"`,
      `COUNT="$(wc -l < "${log}" | tr -d ' ')"`,
      'if [ "$COUNT" = "1" ]; then exit 75; fi',
      'exit 0',
    ].join('\n'),
  );

  const result = await runHubRun([pidFile, 'sh', scriptPath]);
  assert.equal(result.code, 0);

  const lines = readFileSync(runsLog, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.length > 0);
  assert.equal(lines.length, 2);
  assert.match(lines[0] ?? '', /^\d+$/);
  assert.match(lines[1] ?? '', /^\d+$/);
  assert.notEqual(lines[0], lines[1]);
  assert.equal(readFileSync(pidFile, 'utf8').trim(), lines[1]);
});

const runs = (log: string) => readFileSync(log, 'utf8').trim().split('\n').length;
const fast = { ...process.env, HUB_RUN_PAUSE: '1' };

void test('hub-run.sh starts Hub again after a crash or a kill, and stays off after a clean exit', async (t) => {
  const { scriptPath, pidFile, runsLog } = makeFakeCmd(t, (log) =>
    [
      `printf '%s\\n' "$$" >> "${log}"`,
      `COUNT="$(wc -l < "${log}" | tr -d ' ')"`,
      'if [ "$COUNT" = "1" ]; then exit 1; fi',
      'if [ "$COUNT" = "2" ]; then kill -9 $$; fi',
      'exit 0',
    ].join('\n'),
  );
  const result = await runHubRun([pidFile, 'sh', scriptPath], fast);
  assert.equal(result.code, 0);
  assert.equal(runs(runsLog), 3);
  assert.match(result.stderr, /exited with code 1/);
});

void test('hub-run.sh stays off when deploy asked this very process to stop, even if it had to be killed', async (t) => {
  const { scriptPath, pidFile, runsLog } = makeFakeCmd(t, (log) =>
    [`printf '%s\\n' "$$" >> "${log}"`, `printf '%s\\n' "$$" > "$(dirname "${log}")/hub.pid.stop"`, 'kill -9 $$'].join(
      '\n',
    ),
  );
  const result = await runHubRun([pidFile, 'sh', scriptPath], fast);
  assert.equal(result.code, 137);
  assert.equal(runs(runsLog), 1);
});

void test('hub-run.sh gives way when another supervisor took the pid file during its pause', async (t) => {
  const { scriptPath, pidFile, runsLog } = makeFakeCmd(t, (log) =>
    [`printf '%s\\n' "$$" >> "${log}"`, `(sleep 0.3; echo 999999 > "$(dirname "${log}")/hub.pid") &`, 'exit 1'].join(
      '\n',
    ),
  );
  await runHubRun([pidFile, 'sh', scriptPath], fast);
  assert.equal(runs(runsLog), 1);
  assert.equal(readFileSync(pidFile, 'utf8').trim(), '999999');
});

void test('hub-run.sh exports HUB_SUPERVISED=1 to child command', async (t) => {
  const { scriptPath, pidFile } = makeFakeCmd(t, '[ "${HUB_SUPERVISED:-}" = "1" ] && exit 0 || exit 1');
  const env = { ...process.env };
  delete env.HUB_SUPERVISED;

  const result = await runHubRun([pidFile, 'sh', scriptPath], env);
  assert.equal(result.code, 0);
});
