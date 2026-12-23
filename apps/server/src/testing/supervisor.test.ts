import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const script = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const env = (runDir: string) => ({ ...process.env, HUB_E2E_TMP: runDir, HUB_PORT: '0', HUB_MODULES_ROOT: '' });

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 200 && !done(); i++) await sleep(25);
  assert.ok(done(), what);
}

void test('a prepared server touches nothing outside its own folder', async (t) => {
  const runDir = mkdtempSync(join(tmpdir(), 'hub-supervisor-test-'));
  t.after(() => rmSync(runDir, { recursive: true, force: true }));
  const own = join(runDir, 'own');
  mkdirSync(own);
  // What the server now answering would have left in the shared files.
  writeFileSync(join(runDir, 'hub-e2e-storage'), 'the other server');
  writeFileSync(join(runDir, 'hub-e2e-caelestia-scheme.json'), 'changed by a test');
  const child = fork(script('./fake.ts'), { env: { ...env(runDir), HUB_E2E_STORAGE: own }, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const [message] = await once(child, 'message');
  assert.equal(message, 'ready');
  assert.deepEqual(readdirSync(runDir).toSorted(), ['hub-e2e-caelestia-scheme.json', 'hub-e2e-storage', 'own']);
  assert.equal(readFileSync(join(runDir, 'hub-e2e-storage'), 'utf8'), 'the other server');
  assert.equal(readFileSync(join(runDir, 'hub-e2e-caelestia-scheme.json'), 'utf8'), 'changed by a test');
  // Losing the channel is what a killed supervisor looks like from here.
  const gone = once(child, 'exit');
  child.disconnect();
  await gone;
});

function ask(runDir: string, path: string) {
  return new Promise<string>((resolve, reject) => {
    request({ socketPath: join(runDir, 'supervisor.sock'), path, method: 'POST' }, (response) => {
      let body = '';
      response.on('data', (chunk) => (body += String(chunk)));
      response.on('end', () => (response.statusCode === 200 ? resolve(body) : reject(new Error(body))));
    })
      .on('error', reject)
      .end();
  });
}

for (const [how, end] of [
  ['is killed outright', 'kill'],
  ['loses its stdin', 'stdin'],
] as const)
  void test(`no fake server survives a supervisor that ${how}`, async (t) => {
    const runDir = mkdtempSync(join(tmpdir(), 'hub-supervisor-test-'));
    t.after(() => rmSync(runDir, { recursive: true, force: true }));
    const supervisor = spawn(process.execPath, [script('./supervisor.ts')], {
      env: env(runDir),
      stdio: ['pipe', 'ignore', 'inherit'],
    });
    t.after(() => supervisor.kill('SIGKILL'));
    // The first server publishes its folder right before it listens.
    await until(() => readdirSync(runDir).includes('hub-e2e-storage'), 'the first server started');
    await ask(runDir, '/template');
    const pids = z.object({ pid: z.number(), spare: z.number() }).parse(JSON.parse(await ask(runDir, '/next')));
    assert.ok(alive(pids.pid) && alive(pids.spare));
    // Nothing has asked this server anything, so there is nothing to replace.
    assert.equal(await ask(runDir, '/unused'), '{}');
    if (end === 'kill') supervisor.kill('SIGKILL');
    else supervisor.stdin.end();
    await until(() => !alive(pids.pid) && !alive(pids.spare), 'both servers are gone');
  });
