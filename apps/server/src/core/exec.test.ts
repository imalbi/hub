import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { envWithNodeBin, run, streamSpawn } from './exec.ts';

void test('run captures stdout and the exit code without throwing on failure', async () => {
  const ok = await run(process.execPath, ['-e', 'process.stdout.write("hi")']);
  assert.deepEqual(ok, { stdout: 'hi', stderr: '', code: 0 });

  const failed = await run(process.execPath, ['-e', 'process.exit(3)']);
  assert.equal(failed.code, 3);
});

void test('run reports a missing binary and a timeout as a non-zero code', async () => {
  assert.notEqual((await run('hub-no-such-binary', [])).code, 0);
  assert.notEqual((await run(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 100 })).code, 0);
});

void test('envWithNodeBin prepends the node bin directory once', () => {
  const execPath = '/opt/node/bin/node';
  const binDir = '/opt/node/bin';
  assert.equal(envWithNodeBin({ PATH: '/usr/bin' }, execPath).PATH, `${binDir}${delimiter}/usr/bin`);
  assert.equal(
    envWithNodeBin({ PATH: `/usr/bin${delimiter}${binDir}` }, execPath).PATH,
    `/usr/bin${delimiter}${binDir}`,
  );
  assert.equal(envWithNodeBin({}, execPath).PATH, binDir);
});

void test('streamSpawn emits stderr and a non-zero code when the binary is missing', async () => {
  const lines: Array<{ text: string; stream: 'stdout' | 'stderr' }> = [];
  const code = await new Promise<number | null>((resolve) => {
    streamSpawn(
      'hub-no-such-binary',
      [],
      (text, stream) => lines.push({ text, stream }),
      (exitCode) => resolve(exitCode),
    );
  });
  assert.notEqual(code, 0);
  assert.ok(lines.some((entry) => entry.stream === 'stderr' && entry.text.length > 0));
});

void test('kill stops the processes the command started too, not only the command', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-exec-kill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Like `pnpm server:deploy`: the command only waits for the child that does the work.
  const script = '(echo ready; sleep 1; echo done > "$1/finished") & wait';
  const ended = await new Promise<number | null>((resolve) => {
    const child = streamSpawn(
      'sh',
      ['-c', script, 'sh', dir],
      (text) => {
        if (text === 'ready') child.kill();
      },
      resolve,
    );
  });
  assert.equal(ended, null);
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(existsSync(join(dir, 'finished')), false);
});
