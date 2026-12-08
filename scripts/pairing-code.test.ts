import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { newToken } from '../apps/server/src/core/auth.ts';
import { emptyConfig } from '../apps/server/src/core/config.ts';
import { writeHostTokenFile } from '../apps/server/src/core/host-token.ts'; // guard-private: allow Repository import path
import { buildServer } from '../apps/server/src/server.ts';
import { createFakeDesktop } from '../apps/server/src/testing/fake-desktop.ts';

process.env.NODE_ENV = 'test';

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL('./pairing-code.ts', import.meta.url));

function readExecError(error: unknown): { code: number; stdout: string; stderr: string } {
  if (typeof error !== 'object' || error === null) return { code: 1, stdout: '', stderr: '' };
  const record = error;
  const code = 'code' in record && typeof record.code === 'number' ? record.code : 1;
  const stdout = 'stdout' in record && typeof record.stdout === 'string' ? record.stdout : '';
  const stderr = 'stderr' in record && typeof record.stderr === 'string' ? record.stderr : '';
  return { code, stdout, stderr };
}

async function runCli(args: readonly string[], env: NodeJS.ProcessEnv) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return readExecError(error);
  }
}

void test('pairing:code CLI prints 6-digit codes for deck, owner-desk, and node, and fails cleanly on missing or wrong token', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-pairing-cli-'));
  const dbPath = join(dir, 'hub.db');
  const hostToken = newToken();
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop() },
    config: { ...emptyConfig, server: { ...emptyConfig.server, trustLoopback: false } },
    hostToken,
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  const port = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
  const env = { ...process.env, HUB_DB: dbPath, HUB_PORT: String(port) };

  // Missing host.token fails non-zero with a clear message.
  const missing = await runCli([], env);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /host\.token/);

  const tokenPath = await writeHostTokenFile(dbPath, hostToken);

  // Default scope (deck).
  const deck = await runCli([], env);
  assert.equal(deck.code, 0);
  assert.match(deck.stdout, /Codice di abbinamento \(deck\): \d{6}/);
  assert.match(deck.stdout, /Scade alle /);

  // owner-desk code printed by CLI can be redeemed via HTTP.
  const ownerDesk = await runCli(['--scope', 'owner-desk'], env);
  assert.equal(ownerDesk.code, 0);
  const match = /Codice di abbinamento \(owner-desk\): (\d{6})/.exec(ownerDesk.stdout);
  assert.ok(match);
  const redeemRes = await fetch(`http://127.0.0.1:${port}/trpc/pairing.redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: match[1], deviceName: 'CLI Desk' }),
  });
  assert.equal(redeemRes.status, 200);
  const redeemedJson: unknown = await redeemRes.json();
  assert.ok(
    typeof redeemedJson === 'object' &&
      redeemedJson !== null &&
      'result' in redeemedJson &&
      typeof redeemedJson.result === 'object' &&
      redeemedJson.result !== null &&
      'data' in redeemedJson.result &&
      typeof redeemedJson.result.data === 'object' &&
      redeemedJson.result.data !== null &&
      'scope' in redeemedJson.result.data,
  );
  assert.equal(redeemedJson.result.data.scope, 'owner-desk');

  // node scope.
  const node = await runCli(['--scope', 'node'], env);
  assert.equal(node.code, 0);
  assert.match(node.stdout, /Codice di abbinamento \(node\): \d{6}/);

  // Wrong token in host.token gets 401 and does not leak the bogus token.
  const bogus = 'wrong-host-token-value';
  await writeFile(tokenPath, bogus, { encoding: 'utf8', mode: 0o600 });
  const rejected = await runCli([], env);
  assert.notEqual(rejected.code, 0);
  assert.match(rejected.stderr, /401/);
  assert.equal(rejected.stderr.includes(bogus), false);

  // Invalid scope fails non-zero.
  const badScope = await runCli(['--scope', 'invalid'], env);
  assert.notEqual(badScope.code, 0);
});
