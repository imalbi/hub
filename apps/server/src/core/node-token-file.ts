import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const NODE_TOKEN_PERMISSION_MESSAGE = 'node token file permissions too open';

export type ReadNodeTokenResult =
  { ok: true; token: string } | { ok: false; reason: 'missing' | 'permissions' | 'empty'; message: string };

/** Resolves the node token path from config override or next to the node database. */
export function resolveNodeTokenPath(dbPath: string, tokenFile?: string): string {
  return tokenFile ?? join(dirname(dbPath), 'node-token');
}

/** Writes the node token with strict owner-only permissions via a temp file and atomic rename. */
export async function writeNodeTokenFile(path: string, token: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmpPath = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmpPath, token, { encoding: 'utf8', mode: 0o600, flush: true });
    // Enforce 0600 explicitly so a permissive process umask cannot widen the temp file.
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, path);
  } catch (error) {
    try {
      await unlink(tmpPath);
    } catch {
      // Temp file may not exist yet or was already renamed; keep the original failure.
    }
    throw error;
  }
}

/** Reads the node token only when neither group nor other bits are set on the file. */
export async function readNodeTokenFile(path: string): Promise<ReadNodeTokenResult> {
  let info: Stats;
  try {
    info = await stat(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { ok: false, reason: 'missing', message: 'node token file not found' };
    }
    throw error;
  }

  if ((info.mode & 0o077) !== 0) {
    return { ok: false, reason: 'permissions', message: NODE_TOKEN_PERMISSION_MESSAGE };
  }

  const token = (await readFile(path, 'utf8')).trim();
  if (!token) {
    return { ok: false, reason: 'empty', message: 'node token file is empty' };
  }
  return { ok: true, token };
}
