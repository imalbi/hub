import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { CoreConfig } from './config-schema.ts';

/** The server's closed modules, as the PC last heard them: it applies them when it takes over (plan 264). */
export const serverPrivacySchema = z.object({
  closedToAgents: z.array(z.string()),
  closedToAssistant: z.array(z.string()),
  changedAt: z.number().int().nonnegative().optional(),
});
export type ServerPrivacy = z.infer<typeof serverPrivacySchema>;
type PrivacyConfig = Pick<CoreConfig, 'mcp' | 'privacy'>;

export const serverPrivacyPath = (dbPath: string) => join(dirname(dbPath), 'server-privacy.json');

export const privacyOf = ({ mcp, privacy }: PrivacyConfig): ServerPrivacy => ({
  closedToAgents: mcp.closedModules,
  closedToAssistant: privacy.closedToAssistant,
  changedAt: privacy.changedAt,
});

/** A module closed on either side stays closed; the later change also drops the older chat turns. */
export function withServerPrivacy<T extends PrivacyConfig>(config: T, server: ServerPrivacy | undefined): T {
  if (!server) return config;
  const changedAt = Math.max(config.privacy.changedAt ?? 0, server.changedAt ?? 0);
  return {
    ...config,
    mcp: { ...config.mcp, closedModules: [...new Set([...config.mcp.closedModules, ...server.closedToAgents])] },
    privacy: {
      ...config.privacy,
      closedToAssistant: [...new Set([...config.privacy.closedToAssistant, ...server.closedToAssistant])],
      ...(changedAt > 0 ? { changedAt } : {}),
    },
  };
}

/** Undefined until the PC has heard the server once, or when the file cannot be read. */
export async function readServerPrivacy(path: string): Promise<ServerPrivacy | undefined> {
  try {
    return serverPrivacySchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    return undefined;
  }
}

export async function writeServerPrivacy(path: string, privacy: ServerPrivacy) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${randomUUID()}`;
  await writeFile(temporary, JSON.stringify(privacy), { mode: 0o600, flush: true });
  await rename(temporary, path);
}
