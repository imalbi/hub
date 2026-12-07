import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { configFilePath, loadConfig } from './core/config.ts';
import { resolveNodeTokenPath, writeNodeTokenFile } from './core/node-token-file.ts';

const redeemSuccessSchema = z.object({
  result: z.object({
    data: z.object({
      token: z.string().min(1),
      nodeId: z.string().min(1),
      expiresAt: z.number().finite(),
    }),
  }),
});

const redeemErrorSchema = z.object({
  error: z.object({
    message: z.string().min(1),
  }),
});

export type NodePairArgs = {
  code: string;
  name?: string;
};

/** Parses strict CLI arguments for `pnpm node:pair --code <6 digits>`. */
export function parseNodePairArgs(argv: readonly string[]): NodePairArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      code: { type: 'string' },
      name: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const code = values.code?.trim();
  if (!code || !/^\d{6}$/.test(code)) {
    throw new Error('Missing or invalid --code (expected 6 digits)');
  }
  const name = values.name?.trim();
  if (values.name !== undefined && (!name || name.length > 40)) {
    throw new Error('Invalid --name (expected 1 to 40 characters)');
  }
  return { code, ...(name ? { name } : {}) };
}

/** Pairs this secondary node with its configured primary and writes the 0600 token file atomically. */
export async function pairNode({
  argv,
  configPath = configFilePath(),
  dbPath = process.env.HUB_DB ?? join(homedir(), '.local/state/hub/hub.db'),
  fetchImpl = fetch,
}: {
  argv: readonly string[];
  configPath?: string;
  dbPath?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ nodeId: string; expiresAt: number; output: string }> {
  const { code, name } = parseNodePairArgs(argv);
  const config = loadConfig(configPath);
  if (config.server.role !== 'secondary' || !config.server.primary) {
    throw new Error('Config must set server.role = "secondary" with server.primary.url');
  }

  const nodeId = config.server.nodeId;
  const nodeName = name ?? nodeId;
  const tokenPath = resolveNodeTokenPath(dbPath, config.server.primary.tokenFile);
  const endpoint = new URL('/trpc/pairing.redeemNode', config.server.primary.url).toString();

  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, nodeId, name: nodeName }),
  });

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    // Non-JSON responses fall through to HTTP status handling.
  }

  if (!response.ok) {
    const parsedErr = redeemErrorSchema.safeParse(payload);
    const detail = parsedErr.success ? parsedErr.data.error.message : `HTTP ${response.status}`;
    throw new Error(`Node pairing failed: ${detail}`);
  }

  const parsed = redeemSuccessSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error('Unexpected response from primary node');
  }

  const { token, nodeId: pairedNodeId, expiresAt } = parsed.data.result.data;
  await writeNodeTokenFile(tokenPath, token);
  const expiresIso = new Date(expiresAt).toISOString();
  return {
    nodeId: pairedNodeId,
    expiresAt,
    output: `Paired node ${pairedNodeId}, expires ${expiresIso}`,
  };
}

if (import.meta.main) {
  try {
    const result = await pairNode({ argv: process.argv.slice(2) });
    process.stdout.write(`${result.output}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Node pairing failed'}\n`);
    process.exitCode = 1;
  }
}
