import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createNodeLink } from './node-link.ts';
import { readNodeTokenFile, resolveNodeTokenPath, writeNodeTokenFile } from './node-token-file.ts';

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-node-token-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

void test('A15: writeNodeTokenFile writes mode 0o600 atomically with no .tmp left', async (t) => {
  const dir = makeTempDir(t);
  const tokenPath = resolveNodeTokenPath(join(dir, 'hub.db'));
  const fakeToken = 'fake-node-token-a15';

  await writeNodeTokenFile(tokenPath, fakeToken);

  const info = statSync(tokenPath);
  assert.equal(info.mode & 0o777, 0o600);
  const entries = readdirSync(dir);
  assert.deepEqual(entries, ['node-token']);

  const read = await readNodeTokenFile(tokenPath);
  assert.deepEqual(read, { ok: true, token: fakeToken });

  // Overwriting an overly open file still lands at 0o600 atomically.
  chmodSync(tokenPath, 0o644);
  await writeNodeTokenFile(tokenPath, `${fakeToken}_2`);
  assert.equal(statSync(tokenPath).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ['node-token']);
});

void test('A15: 0o644 token file makes link refuse to start, logs fixed line without token, and opens no socket', async (t) => {
  const dir = makeTempDir(t);
  const tokenPath = join(dir, 'node-token');
  const fakeToken = 'fake-node-token-a15-perms';
  writeFileSync(tokenPath, fakeToken, { mode: 0o644 });
  chmodSync(tokenPath, 0o644);

  const logs: Array<{ level: string; obj: Record<string, unknown>; msg: string }> = [];
  let socketsOpened = 0;

  const link = createNodeLink({
    nodeId: 'pc-main',
    primaryUrl: 'https://hub.example.test',
    tokenPath,
    log: {
      info: (obj, msg) => logs.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => logs.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => logs.push({ level: 'error', obj, msg }),
    },
    connectSocket: () => {
      socketsOpened += 1;
      throw new Error('should not open socket');
    },
  });

  const started = await link.start();
  assert.equal(started, false);
  assert.equal(socketsOpened, 0);
  assert.equal(
    logs.some((entry) => entry.level === 'error' && entry.msg === 'node token file permissions too open'),
    true,
  );
  assert.equal(JSON.stringify(logs).includes(fakeToken), false);
});
