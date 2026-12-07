/* oxlint-disable no-underscore-dangle -- tRPC exposes procedures and metadata through _def. */
import type { AnyProcedure, AnyRouter } from '@trpc/server';
import { z } from 'zod';
import type { CoreConfig } from './config-schema.ts';

export type RemotePolicy = CoreConfig['server']['remotePolicy'];

export const HARD_DENIED_PREFIXES: ReadonlySet<string> = new Set([
  'settings',
  'catalog',
  'devices',
  'pairing',
  'agents',
  'extraction',
  'backup',
  'confirmations',
  'assistant',
  'voice',
  'brief',
  'registry',
  'modules',
  'nodes',
  'jobs',
  'schedules',
]);

export const DEFAULT_REMOTE_POLICY: RemotePolicy = {
  allowDanger: false,
  denyActions: ['system.powerOff', 'system.reboot'],
};

const remoteMetaSchema = z.object({
  danger: z.boolean().optional(),
  pageOnly: z.boolean().optional(),
  job: z.boolean().optional(),
  deviceForbidden: z.boolean().optional(),
});

function isProcedure(value: unknown): value is AnyProcedure {
  return typeof value === 'function' && '_def' in value;
}

export type RemotePolicyDecision = { allowed: true } | { allowed: false; reason: string };

/** Secondary-side gate enforced before `callTRPCProcedure` on every inbound `req` and `sub-start`. */
export function checkRemotePolicy({
  path,
  kind,
  router,
  allowedModules,
  policy = DEFAULT_REMOTE_POLICY,
}: {
  path: string;
  kind: 'query' | 'mutation' | 'subscription';
  router: AnyRouter;
  allowedModules: ReadonlySet<string>;
  policy?: RemotePolicy;
}): RemotePolicyDecision {
  const firstSegment = path.split('.')[0] ?? '';
  if (!firstSegment || HARD_DENIED_PREFIXES.has(firstSegment)) {
    return { allowed: false, reason: 'Action blocked by remote policy' };
  }
  if (!allowedModules.has(firstSegment)) {
    return { allowed: false, reason: 'Module not remote-callable' };
  }
  if (policy.allowModules !== undefined && !policy.allowModules.includes(firstSegment)) {
    return { allowed: false, reason: 'Module not allowed by remote policy' };
  }
  if (policy.denyActions.includes(path)) {
    return { allowed: false, reason: 'Action denied by remote policy' };
  }

  const procedure: unknown = router._def.procedures[path];
  if (!isProcedure(procedure)) return { allowed: true };

  const rawMeta: unknown = procedure._def.meta;
  if (rawMeta === undefined) return { allowed: true };
  // Fail closed: metadata the gate cannot read might carry danger, pageOnly or job.
  const meta = remoteMetaSchema.safeParse(rawMeta);
  if (!meta.success) return { allowed: false, reason: 'Unreadable action metadata' };

  if (meta.data.pageOnly) return { allowed: false, reason: 'Page-only action denied remotely' };
  if (meta.data.job) return { allowed: false, reason: 'Job action denied remotely' };
  if (meta.data.danger && !policy.allowDanger) return { allowed: false, reason: 'Dangerous action denied remotely' };
  if (kind === 'subscription' && meta.data.deviceForbidden) {
    return { allowed: false, reason: 'Device-forbidden subscription denied remotely' };
  }
  return { allowed: true };
}
