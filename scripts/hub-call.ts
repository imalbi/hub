import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { defaultDbPath, resolveHostTokenPath } from '../apps/server/src/core/host-token.ts'; // guard-private: allow Repository import path

export const USAGE = 'Uso: pnpm hub:call <procedura> [input JSON] [--write]';

/**
 * Calls one procedure of the Hub on this machine with its `host.token`, so whoever has ssh to the server can read it
 * and, with `--write`, act on it. A call is a read unless `--write` says otherwise.
 */
export async function hubCall(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: { write: { type: 'boolean' } },
    strict: true,
    allowPositionals: true,
  });
  const [procedure, json, ...extra] = positionals;
  if (!procedure || !/^[\w.]+$/.test(procedure) || extra.length > 0) throw new Error(USAGE);
  const input = json === undefined ? undefined : JSON.stringify(JSON.parse(json));
  const token = (await readFile(resolveHostTokenPath(defaultDbPath(env)), 'utf8')).trim();
  const url = new URL(`http://127.0.0.1:${env.HUB_PORT || 4180}/trpc/${procedure}`);
  if (!values.write && input !== undefined) url.searchParams.set('input', input);
  const response = await fetch(url, {
    method: values.write ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: values.write ? (input ?? '{}') : undefined,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`);
  return text;
}

if (import.meta.main) {
  try {
    process.stdout.write(`${await hubCall(process.argv.slice(2))}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : USAGE}\n`);
    process.exitCode = 1;
  }
}
