// Playwright's fake server: runs `fake.ts` as a child and, on request, replaces it with one prepared in advance, so a
// test can start from a known state. The child takes the port itself, so HTTP and WebSockets have nothing in between.
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, fstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const runDir = process.env.HUB_E2E_TMP ?? '';
if (!runDir) throw new Error('supervisor: HUB_E2E_TMP is not set');
const template = join(runDir, 'hub-e2e-template');
// Every test starts a server: Node keeps the compiled code here, so only the first one compiles it.
const compileCache = fileURLToPath(new URL('../../node_modules/.cache/e2e-compile', import.meta.url));
const children = new Set<ChildProcess>();

/** Resolves when the child says `expected`; rejects if it exits first. */
function said(child: ChildProcess, expected: string) {
  return new Promise<void>((resolve, reject) => {
    const exited = () => reject(new Error(`fake server exited before "${expected}"`));
    const heard = (message: unknown) => {
      if (message !== expected) return;
      child.off('exit', exited).off('message', heard);
      resolve();
    };
    child.once('exit', exited).on('message', heard);
  });
}

function prepare(dir: string) {
  const storage = mkdtempSync(join(dir, 'hub-e2e-state-'));
  if (existsSync(template)) cpSync(template, storage, { recursive: true });
  const child = fork(fileURLToPath(new URL('./fake.ts', import.meta.url)), {
    env: { ...process.env, HUB_E2E_STORAGE: storage, NODE_COMPILE_CACHE: compileCache },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  children.add(child);
  child.once('exit', (code) => {
    children.delete(child);
    // The answering server died on its own: end too, so Playwright sees the failure.
    if (child === current.child) process.exit(code ?? 1);
  });
  const ready = said(child, 'ready');
  ready.catch(() => {}); // Reported by whoever takes this server over.
  const server = { child, storage, ready, used: false };
  child.on('message', (message) => {
    if (message === 'used') server.used = true;
  });
  return server;
}

async function takeOver(server: ReturnType<typeof prepare>) {
  await server.ready;
  const serving = said(server.child, 'serving');
  server.child.send('go');
  await serving;
}

/** A copy of the answering server's folder. Its databases are live, so SQLite copies them itself. */
function saveTemplate(from: string) {
  rmSync(template, { recursive: true, force: true });
  cpSync(from, template, { recursive: true, filter: (path) => !/\.db(-wal|-shm)?$|host\.token$/.test(path) });
  for (const name of readdirSync(from, { recursive: true, encoding: 'utf8' })) {
    if (!name.endsWith('.db')) continue;
    const db = new DatabaseSync(join(from, name));
    db.prepare('VACUUM INTO ?').run(join(template, name));
    db.close();
  }
}

let spare: ReturnType<typeof prepare> | undefined;

async function next(dir: string) {
  if (!existsSync(template)) throw new Error('no template: the pairing setup has not run');
  const server = spare ?? prepare(dir);
  spare = undefined;
  await server.ready;
  const old = current;
  current = server;
  if (old.child.exitCode === null && old.child.signalCode === null) {
    const gone = once(old.child, 'exit');
    old.child.kill('SIGKILL');
    await gone;
  }
  await takeOver(server);
  rmSync(old.storage, { recursive: true, force: true });
  // Prepared while the test runs, so the next one does not wait for it.
  spare = prepare(dir);
  return { pid: server.child.pid, spare: spare.child.pid };
}

function stop() {
  for (const child of children) child.kill('SIGKILL');
}
process.on('exit', stop);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => process.exit());
// Playwright holds the other end of stdin: it closes when Playwright is gone, however it went.
const stdin = fstatSync(0);
if (stdin.isFIFO() || stdin.isSocket()) process.stdin.on('end', () => process.exit()).resume();

async function run(action: string | undefined) {
  if (action === '/template') return saveTemplate(current.storage);
  if (action === '/next' || (action === '/unused' && current.used)) return next(runDir);
  return undefined;
}

const control = createServer((request, response) => {
  const work = run(request.url);
  work.then(
    (result) => response.end(JSON.stringify(result ?? {})),
    (error: unknown) => response.writeHead(500).end(String(error)),
  );
});

let current = prepare(runDir);
control.listen(join(runDir, 'supervisor.sock'));
await takeOver(current);
