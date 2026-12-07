import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { z } from 'zod';
import { emptyConfig, type Config } from './core/config.ts';
import { buildServer } from './server.ts';

process.env.NODE_ENV = 'test';

const execFileAsync = promisify(execFile);
const nodePairEntry = new URL('./node-pair.ts', import.meta.url).pathname;

type CliResult = { code: number; stdout: string; stderr: string };

async function runCli(args: readonly string[], env: Record<string, string>): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [nodePairEntry, ...args], {
      env: { ...process.env, ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && 'stdout' in error && 'stderr' in error) {
      return {
        code: typeof error.code === 'number' ? error.code : 1,
        stdout: String(error.stdout),
        stderr: String(error.stderr),
      };
    }
    throw error;
  }
}

async function setupPrimaryFixture(t: test.TestContext) {
  const primaryConfig: Config = {
    ...emptyConfig,
    server: { ...emptyConfig.server, role: 'primary' },
  };
  const app = buildServer({ dbPath: ':memory:', config: primaryConfig });
  const port = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
  t.after(() => app.close());

  const dir = mkdtempSync(join(tmpdir(), 'hub-node-pair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const configPath = join(dir, 'secondary-config.json');
  const dbPath = join(dir, 'state', 'hub.db');
  const tokenPath = join(dir, 'state', 'node-token');
  writeFileSync(
    configPath,
    JSON.stringify({
      server: {
        role: 'secondary',
        nodeId: 'pc-main',
        primary: { url: `http://127.0.0.1:${port}` },
      },
    }),
  );

  return { app, port, configPath, dbPath, tokenPath };
}

void test('A17: node:pair creates 0o600 token file, exits 0, and prints node id without token', async (t) => {
  const { app, configPath, dbPath, tokenPath } = await setupPrimaryFixture(t);

  const codeRes = await app.inject({
    method: 'POST',
    url: '/trpc/pairing.createCode',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ scope: 'node' }),
  });
  const code = z.object({ result: z.object({ data: z.object({ code: z.string() }) }) }).parse(codeRes.json()).result
    .data.code;

  const result = await runCli(['--code', code], {
    HUB_CONFIG: configPath,
    HUB_DB: dbPath,
  });

  assert.equal(result.code, 0, result.stderr);
  assert.equal(existsSync(tokenPath), true);
  assert.equal(statSync(tokenPath).mode & 0o777, 0o600);

  const token = readFileSync(tokenPath, 'utf8').trim();
  assert.equal(token.length, 43);
  assert.equal(result.stdout.includes('pc-main'), true);
  assert.equal(result.stdout.includes(token), false);
});

void test('A17: node:pair exits 1 with no file created on wrong code or unknown flag', async (t) => {
  const { configPath, dbPath, tokenPath } = await setupPrimaryFixture(t);

  const wrongCode = await runCli(['--code', '000000'], {
    HUB_CONFIG: configPath,
    HUB_DB: dbPath,
  });
  assert.equal(wrongCode.code, 1);
  assert.match(wrongCode.stderr, /Invalid or expired code/);
  assert.equal(existsSync(tokenPath), false);

  const unknownFlag = await runCli(['--code', '123456', '--unknown-flag'], {
    HUB_CONFIG: configPath,
    HUB_DB: dbPath,
  });
  assert.equal(unknownFlag.code, 1);
  assert.match(unknownFlag.stderr, /Unknown option/);
  assert.equal(existsSync(tokenPath), false);
});
