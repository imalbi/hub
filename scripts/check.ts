import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { defaultModuleRoots } from '../apps/server/src/core/discovery.ts';
import { findModules } from './check-modules.ts';
import {
  combineHashes,
  hashDirectory,
  hasPassStamp,
  stampsPath,
  worktreeTree,
  writePassStamp,
} from './verify-stamp.ts';

export function checkInputHash() {
  return combineHashes(
    worktreeTree(),
    ...findModules(defaultModuleRoots).map(({ name, folder }) => combineHashes(name, hashDirectory(folder))),
  );
}

export function checkCacheEnabled() {
  return process.env.HUB_MODULES_ROOT === undefined && process.env.HUB_GUARD_STAGED !== '1';
}

/** Each step leads its own process group, so its grandchildren end with it. */
function stopAll(children: Set<ChildProcess>) {
  for (const { pid } of children) {
    if (pid === undefined) continue;
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
  }
}

export async function runCheck() {
  const cache = checkCacheEnabled();
  const stamps = cache ? stampsPath() : undefined;
  const startHash = cache ? checkInputHash() : undefined;
  if (stamps && startHash && hasPassStamp(stamps, 'check', startHash)) {
    process.stdout.write('check: skipped (cached)\n');
    return 0;
  }
  // The two long ones beside the quick ones in a row; a failure stops the others.
  // Every test file is a process of its own: Node keeps the compiled code here between them.
  const env = { NODE_COMPILE_CACHE: resolve('node_modules/.cache/node-compile'), ...process.env };
  const running = new Set<ChildProcess>();
  let failed = 0;
  async function lane(steps: string[]) {
    for (const step of steps) {
      if (failed) return;
      const started = Date.now();
      const child = spawn('pnpm', [step], { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env });
      running.add(child);
      // Whole blocks, so two steps never mix their lines.
      const output: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => output.push(chunk));
      const code = await new Promise<number>((done) => {
        child.on('error', () => done(1)).on('close', (exit) => done(exit ?? 1));
      });
      running.delete(child);
      if (failed) return;
      process.stdout.write(Buffer.concat(output));
      process.stdout.write(`check: ${step} exit ${code} after ${Math.round((Date.now() - started) / 1000)}s\n`);
      if (code !== 0) {
        failed = code;
        stopAll(running);
      }
    }
  }
  const interrupted = (signal: NodeJS.Signals) => {
    stopAll(running);
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', interrupted).on('SIGTERM', interrupted);
  await Promise.all([lane(['guard', 'typecheck', 'lint', 'format:check']), lane(['check:modules']), lane(['test'])]);
  process.off('SIGINT', interrupted).off('SIGTERM', interrupted);
  if (failed) return failed;
  if (stamps && startHash) {
    if (checkInputHash() === startHash) writePassStamp(stamps, 'check', startHash);
    else process.stderr.write('check: inputs changed; stamp not written\n');
  }
  return 0;
}

if (import.meta.main) process.exitCode = await runCheck();
