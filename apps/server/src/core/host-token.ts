import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeNodeTokenFile } from './node-token-file.ts';

/** Default core database path: `$HUB_DB` or `$HOME/.local/state/hub/hub.db`. */
export function defaultDbPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.HUB_DB ?? join(home, '.local/state/hub/hub.db');
}

/** Path of the per-boot host secret file next to the database. */
export function resolveHostTokenPath(dbPath: string): string {
  return join(dirname(dbPath), 'host.token');
}

/** Writes the per-boot host token with mode 0600 next to the database, overwriting any previous token. */
export async function writeHostTokenFile(dbPath: string, token: string): Promise<string> {
  const path = resolveHostTokenPath(dbPath);
  await writeNodeTokenFile(path, token);
  return path;
}
