import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { defaultDbPath, resolveHostTokenPath } from '../apps/server/src/core/host-token.ts'; // guard-private: allow Repository import path

export type PairingCliScope = 'deck' | 'owner-desk' | 'guest' | 'node';

const VALID_SCOPES: ReadonlySet<string> = new Set<PairingCliScope>(['deck', 'owner-desk', 'guest', 'node']);
const DEFAULT_PORT = 4180;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isPairingCliScope(value: string): value is PairingCliScope {
  return VALID_SCOPES.has(value);
}

/** Parses strict CLI arguments for `pnpm pairing:code [--scope deck|owner-desk|guest|node]`. */
export function parsePairingCodeArgs(argv: readonly string[]): { help: boolean; scope: PairingCliScope } {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      scope: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) return { help: true, scope: 'deck' };
  const rawScope = values.scope ?? 'deck';
  if (!isPairingCliScope(rawScope)) {
    throw new Error(`Invalid --scope "${rawScope}" (expected deck, owner-desk, guest, or node)`);
  }
  return { help: false, scope: rawScope };
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid HUB_PORT "${raw}"`);
  }
  return port;
}

function extractErrorMessage(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const err = payload.error;
  if (!isRecord(err)) return undefined;
  return typeof err.message === 'string' && err.message.length > 0 ? err.message : undefined;
}

function parseCreateCodeData(payload: unknown): { code: string; expiresAt: number; scope: string } | undefined {
  if (!isRecord(payload) || !isRecord(payload.result) || !isRecord(payload.result.data)) return undefined;
  const { code, expiresAt, scope } = payload.result.data;
  if (
    typeof code !== 'string' ||
    typeof expiresAt !== 'number' ||
    !Number.isFinite(expiresAt) ||
    typeof scope !== 'string'
  ) {
    return undefined;
  }
  return { code, expiresAt, scope };
}

function formatTimeIt(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('it-IT', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

/** Reads `host.token` next to the configured database and requests a pairing code from local Hub. */
export async function requestPairingCode({
  argv,
  env = process.env,
  fetchImpl = fetch,
}: {
  argv: readonly string[];
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<{ help: boolean; output: string; code?: string; expiresAt?: number; scope?: string }> {
  const { help, scope } = parsePairingCodeArgs(argv);
  if (help) {
    return {
      help: true,
      output: 'Uso: pnpm pairing:code [--scope deck|owner-desk|guest|node]',
    };
  }

  const dbPath = defaultDbPath(env);
  const tokenPath = resolveHostTokenPath(dbPath);
  const port = parsePort(env.HUB_PORT);

  let hostToken: string;
  try {
    hostToken = (await readFile(tokenPath, 'utf8')).trim();
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'ERR';
    throw new Error(`Impossibile leggere il token host in ${tokenPath} (${code}): verifica che Hub sia avviato.`, {
      cause: error,
    });
  }
  if (!hostToken) {
    throw new Error(`Il file token host ${tokenPath} è vuoto: riavvia Hub e riprova.`);
  }

  const response = await fetchImpl(`http://127.0.0.1:${port}/trpc/pairing.createCode`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${hostToken}`,
    },
    body: JSON.stringify({ scope }),
  });

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    // Non-JSON responses fall through to HTTP status handling.
  }

  if (response.status === 401) {
    throw new Error('Token host rifiutato (401): verifica che Hub sia avviato sullo stesso database.');
  }
  if (!response.ok) {
    const detail = extractErrorMessage(payload) ?? `HTTP ${response.status}`;
    throw new Error(`Richiesta codice di abbinamento fallita: ${detail}`);
  }

  const data = parseCreateCodeData(payload);
  if (!data) {
    throw new Error('Risposta inattesa dal server Hub.');
  }

  const secondsLeft = Math.max(0, Math.ceil((data.expiresAt - Date.now()) / 1000));
  const expiresTime = formatTimeIt(data.expiresAt);
  return {
    help: false,
    code: data.code,
    expiresAt: data.expiresAt,
    scope: data.scope,
    output: `Codice di abbinamento (${data.scope}): ${data.code}\nScade alle ${expiresTime} (tra ${secondsLeft} s)`,
  };
}

if (import.meta.main) {
  try {
    const result = await requestPairingCode({ argv: process.argv.slice(2) });
    process.stdout.write(`${result.output}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Errore richiesta codice di abbinamento'}\n`);
    process.exitCode = 1;
  }
}
