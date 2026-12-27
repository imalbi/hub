// When the last copy outside home was made: one small file in a backup folder, holding a time and nothing else.
// `deploy/restic-backup.ts` writes it on the PC; the PC hands it to the server, which keeps the same file.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const OFFSITE_HEADER = 'x-hub-offsite-at';

export async function readOffsite(dir: string): Promise<number | null> {
  try {
    const data: unknown = JSON.parse(await readFile(join(dir, 'offsite.json'), 'utf8'));
    const at = typeof data === 'object' && data !== null && 'at' in data ? data.at : null;
    return typeof at === 'number' && Number.isSafeInteger(at) && at > 0 ? at : null;
  } catch {
    return null;
  }
}

/** Keeps the newest time. */
export async function recordOffsite(dir: string, at: number) {
  if (at <= ((await readOffsite(dir)) ?? 0)) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const partial = join(dir, 'offsite.json.partial');
  await writeFile(partial, JSON.stringify({ at }), { mode: 0o600 });
  await rename(partial, join(dir, 'offsite.json'));
}
