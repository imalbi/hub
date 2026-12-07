import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run as defaultRun } from './exec.ts';
import type { Run } from './exec.ts';

/** Reads the deployed `build-id` stamp first; outside a deploy tree, falls back to the local git short SHA. */
export async function readBuildId(root: string, run: Run = defaultRun): Promise<string> {
  try {
    const stamped = (await readFile(join(root, 'build-id'), 'utf8')).trim();
    if (stamped) return stamped;
  } catch {
    // Missing or unreadable build-id falls through to git.
  }

  const result = await run('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: root });
  if (result.code === 0) {
    const sha = result.stdout.trim();
    if (sha) return sha;
  }
  return 'unknown';
}
