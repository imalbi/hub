import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareFullDemo, seedFullDemoLavoro, seedFullDemoStudy } from './demo-full.ts';
import { seedDemo } from './demo-seed.ts';

const WARMUP_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 150;
const WARMUP_CONCURRENCY = 8;
const MAX_WARMUP_MODULES = 500;
const SCRIPT_TAG = /<script\b[^>]*>/gi;
const MODULE_TYPE = /\btype\s*=\s*["']module["']/i;
const SRC_ATTR = /\bsrc\s*=\s*["']([^"']+)["']/i;
const IMPORT_SPEC = /(?:^|[\s;{}])(?:from\s+|import\s*\(?\s*)["'](\/[^"'\s)]+)["']/g;

export function extractModuleScripts(html: string): string[] {
  const urls: string[] = [];
  for (const [tag] of html.matchAll(SCRIPT_TAG)) {
    if (!MODULE_TYPE.test(tag)) continue;
    const match = SRC_ATTR.exec(tag);
    const raw = match?.[1];
    if (!raw) continue;
    const src = raw.replaceAll('&amp;', '&');
    if (src.startsWith('/') && !src.startsWith('//')) urls.push(src);
  }
  return urls;
}

export function extractModuleImports(code: string): string[] {
  const urls: string[] = [];
  for (const match of code.matchAll(IMPORT_SPEC)) {
    const spec = match[1];
    if (spec && !spec.startsWith('//')) urls.push(spec);
  }
  return urls;
}

export function formatDemoBanner(webPort: number, root: string, ready: boolean): string {
  const lines = [
    `Demo: http://localhost:${webPort}/desk`,
    `Deck: http://localhost:${webPort}/deck`,
    `Temporary data: ${root}`,
  ];
  if (!ready) lines.push('First page may be slow: the warmup did not finish.');
  lines.push('Ctrl+C to stop.');
  return `${lines.join('\n')}\n`;
}

async function waitForOk(
  url: string,
  deadline: number,
  intervalMs: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Response> {
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Demo warmup aborted');
    try {
      const response = await fetchImpl(url, { signal });
      if (response.ok) return response;
    } catch {
      if (signal?.aborted) throw new Error('Demo warmup aborted');
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(intervalMs, remaining), undefined, { signal }).catch(() => {});
  }
  throw new Error(`Timed out waiting for ${url}`);
}

export async function prepareDemo({
  serverUrl,
  webUrl,
  fetchImpl = fetch,
  seedImpl = seedDemo,
  timeoutMs = WARMUP_TIMEOUT_MS,
  intervalMs = POLL_INTERVAL_MS,
  signal,
}: {
  serverUrl: string;
  webUrl: string;
  fetchImpl?: typeof fetch;
  seedImpl?: (baseUrl: string) => Promise<void>;
  timeoutMs?: number;
  intervalMs?: number;
  signal?: AbortSignal;
}): Promise<{ ready: boolean; error?: string }> {
  const deadline = Date.now() + timeoutMs;
  try {
    await waitForOk(`${serverUrl}/trpc/health`, deadline, intervalMs, fetchImpl, signal);
    await seedImpl(serverUrl);
    const deskResponse = await waitForOk(`${webUrl}/desk`, deadline, intervalMs, fetchImpl, signal);
    const html = await deskResponse.text();
    const scripts = extractModuleScripts(html);
    const visited = new Set<string>(scripts);
    const queue: string[] = [];
    const enqueue = (paths: readonly string[]) => {
      for (const path of paths) {
        if (visited.size >= MAX_WARMUP_MODULES) return;
        if (!visited.has(path)) {
          visited.add(path);
          queue.push(path);
        }
      }
    };
    await Promise.all(
      scripts.map(async (path) => {
        const res = await waitForOk(`${webUrl}${path}`, deadline, intervalMs, fetchImpl, signal);
        const type = res.headers.get('content-type') ?? '';
        const text = await res.text();
        if (type.includes('javascript')) enqueue(extractModuleImports(text));
      }),
    );
    const worker = async () => {
      while (queue.length > 0 && Date.now() < deadline) {
        if (signal?.aborted) break;
        const path = queue.shift();
        if (!path) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const res = await fetchImpl(`${webUrl}${path}`, { signal }).catch(() => null);
        if (!res?.ok) continue;
        const type = res.headers.get('content-type') ?? '';
        if (type.includes('javascript')) enqueue(extractModuleImports(await res.text()));
        else await res.arrayBuffer();
      }
    };
    await Promise.all(Array.from({ length: WARMUP_CONCURRENCY }, worker));
    if (Date.now() >= deadline) throw new Error(`Timed out warming ${webUrl}/desk`);
    return { ready: true };
  } catch (error) {
    return { ready: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function parseDemoArgs(argv: readonly string[]): { full: boolean } {
  let full = false;
  for (const arg of argv) {
    if (arg === '--full') full = true;
    else throw new Error(`Unknown demo option: ${arg}`);
  }
  return { full };
}

export function demoEnvironment(
  root: string,
  serverPort: number,
  webPort: number,
  modulesRoot: string = join(root, 'empty'),
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HUB_PORT: String(serverPort),
    HUB_E2E_WEB_PORT: String(webPort),
    HUB_E2E_TMP: root,
    HUB_E2E_DIST: join(root, 'empty'),
    HUB_MODULES_ROOT: modulesRoot,
    HUB_INSTALLED_MODULES_ROOT: join(root, 'empty'),
    HUB_EXAMPLE_MODULES: '0',
    HUB_E2E_ASSISTANT: '1',
    HUB_VITE_CACHE: join(root, 'vite'),
  };
}

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a demo port');
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}

async function runDemo() {
  const { full } = parseDemoArgs(process.argv.slice(2));
  const root = await mkdtemp(join(tmpdir(), 'hub-demo-'));
  try {
    await mkdir(join(root, 'empty'));
    const cwd = fileURLToPath(new URL('../', import.meta.url));
    const fullDemo = full ? await prepareFullDemo({ hubRoot: cwd, demoRoot: root }) : null;
    const serverPort = await freePort();
    let webPort = await freePort();
    while (webPort === serverPort) webPort = await freePort();
    const env = demoEnvironment(root, serverPort, webPort, fullDemo?.modulesRoot);
    const seedImpl = async (baseUrl: string) => {
      await seedDemo(baseUrl);
      const seeds = [
        { name: 'study', ready: fullDemo?.studyReady, seed: seedFullDemoStudy },
        { name: 'lavoro', ready: fullDemo?.linkedModules.includes('lavoro'), seed: seedFullDemoLavoro },
      ];
      for (const { name, ready, seed } of seeds) {
        if (!ready) continue;
        try {
          await seed(baseUrl);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          process.stdout.write(`Skipping demo ${name} data: ${reason}\n`);
        }
      }
    };
    const children = [
      spawn(process.execPath, ['apps/server/src/testing/fake.ts'], { cwd, env, stdio: 'inherit' }),
      spawn(
        process.execPath,
        ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
        {
          cwd: join(cwd, 'apps/web'),
          env,
          stdio: 'inherit',
        },
      ),
    ];
    const completions = children.map((child) => once(child, 'close'));
    const warmupAbort = new AbortController();
    const stop = () => {
      warmupAbort.abort();
      for (const child of children) child.kill('SIGTERM');
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const earlyExit = Promise.race(completions).then(([code]) => ({
      exited: true as const,
      code: typeof code === 'number' ? code : 0,
    }));
    try {
      const outcome = await Promise.race([
        prepareDemo({
          serverUrl: `http://localhost:${serverPort}`,
          webUrl: `http://localhost:${webPort}`,
          seedImpl,
          signal: warmupAbort.signal,
        }).then((result) => ({ exited: false as const, ...result })),
        earlyExit,
      ]);
      if (outcome.exited) {
        process.exitCode = outcome.code;
        return;
      }
      if (!outcome.ready && outcome.error) process.stderr.write(`Demo warmup warning: ${outcome.error}\n`);
      process.stdout.write(formatDemoBanner(webPort, root, outcome.ready));
      const { code } = await earlyExit;
      process.exitCode = code;
    } finally {
      stop();
      await Promise.all(completions);
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) await runDemo();
