import { execFile, spawn } from 'node:child_process';
import { delimiter, dirname } from 'node:path';
import { createInterface } from 'node:readline';

export function envWithNodeBin(base: NodeJS.ProcessEnv = process.env, execPath = process.execPath): NodeJS.ProcessEnv {
  const binDir = dirname(execPath);
  const current = base.PATH ?? '';
  if (current.split(delimiter).includes(binDir)) return base;
  return { ...base, PATH: current ? `${binDir}${delimiter}${current}` : binDir };
}

export type StreamSpawn = (
  bin: string,
  args: string[],
  line: (text: string, stream: 'stdout' | 'stderr') => void,
  end: (code: number | null) => void,
) => { kill: () => void };

export const streamSpawn: StreamSpawn = (bin, args, line, end) => {
  // Its own process group, so `kill` also reaches what the command started (pnpm runs the real work in a child).
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: envWithNodeBin(), detached: true });
  createInterface({ input: child.stdout }).on('line', (text) => line(text, 'stdout'));
  createInterface({ input: child.stderr }).on('line', (text) => line(text, 'stderr'));
  child.on('error', (error) => line(error.message, 'stderr'));
  child.on('close', end);
  return {
    kill: () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The whole group is already gone.
      }
    },
  };
};

export type RunResult = { stdout: string; stderr: string; code: number };
export type RunOptions = { timeoutMs?: number; cwd?: string; env?: Record<string, string> };
export type Run = (bin: string, args: string[], options?: RunOptions) => Promise<RunResult>;

// pw-dump on a busy desktop is hundreds of KB and grows with every stream; Node's 1 MB default would kill it.
const MAX_BUFFER = 16 * 1024 * 1024;

/** Spawns `bin` with an argument array (never a shell). A non-zero exit, a missing binary or a timeout is a code, not a throw. */
export const run: Run = (bin, args, { timeoutMs = 3000, cwd, env } = {}) =>
  new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER,
        encoding: 'utf8',
        cwd,
        env: env ? { ...process.env, ...env } : undefined,
      },
      (error, stdout, stderr) => {
        // error.code is the exit status for a failed run, and a string (ENOENT) or null (killed) otherwise.
        resolve({ stdout, stderr, code: error ? (typeof error.code === 'number' ? error.code : -1) : 0 });
      },
    );
  });
