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
  'registry',
  'modules',
  'nodes',
  'jobs',
  'schedules',
  'pill',
  'bar',
]);

/** Core routers a `pc` caller may reach on the secondary (the router's own procedures still run as the PC). */
export const PC_CALLER_PREFIXES: ReadonlySet<string> = new Set(['voice', 'catalog']);

export const DEFAULT_REMOTE_POLICY: RemotePolicy = {
  allowDanger: false,
  denyActions: ['system.powerOff', 'system.reboot'],
};

export const capabilityRunsOnSchema = z
  .string()
  .regex(/^capability:[a-z][a-z\d-]{0,39}$/)
  .refine((value): value is `capability:${string}` => value.startsWith('capability:'));

const remoteMetaSchema = z.object({
  danger: z.boolean().optional(),
  pageOnly: z.boolean().optional(),
  job: z.boolean().optional(),
  deviceForbidden: z.boolean().optional(),
  runsOn: capabilityRunsOnSchema.optional(),
  primaryOnly: z.boolean().optional(),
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
  pcCaller = false,
}: {
  path: string;
  kind: 'query' | 'mutation' | 'subscription';
  router: AnyRouter;
  allowedModules: ReadonlySet<string>;
  policy?: RemotePolicy;
  /** The primary forwarded a desk the owner allowed to use the PC: only the PC-bound core routers are reachable. */
  pcCaller?: boolean;
}): RemotePolicyDecision {
  const firstSegment = path.split('.')[0] ?? '';
  if (pcCaller) {
    return PC_CALLER_PREFIXES.has(firstSegment) && isProcedure(router._def.procedures[path])
      ? { allowed: true }
      : { allowed: false, reason: 'Action blocked by remote policy' };
  }
  if (!firstSegment || HARD_DENIED_PREFIXES.has(firstSegment)) {
    return { allowed: false, reason: 'Action blocked by remote policy' };
  }

  const procedure: unknown = router._def.procedures[path];
  const rawMeta: unknown = isProcedure(procedure) ? procedure._def.meta : undefined;
  // Fail closed: metadata the gate cannot read might carry danger, pageOnly, job or runsOn.
  const meta = rawMeta !== undefined ? remoteMetaSchema.safeParse(rawMeta) : undefined;
  if (meta && !meta.success) return { allowed: false, reason: 'Unreadable action metadata' };

  const hasCapabilityAction =
    isProcedure(procedure) &&
    procedure._def.type === kind &&
    Boolean(meta?.success && meta.data.runsOn?.startsWith('capability:'));

  if (!allowedModules.has(firstSegment) && !hasCapabilityAction) {
    return { allowed: false, reason: 'Module not remote-callable' };
  }
  if (policy.allowModules !== undefined && !policy.allowModules.includes(firstSegment)) {
    return { allowed: false, reason: 'Module not allowed by remote policy' };
  }
  if (policy.denyActions.includes(path)) {
    return { allowed: false, reason: 'Action denied by remote policy' };
  }

  if (!isProcedure(procedure) || !meta?.success) return { allowed: true };

  if (meta.data.primaryOnly) return { allowed: false, reason: 'Primary-only action denied remotely' };
  if (meta.data.pageOnly) return { allowed: false, reason: 'Page-only action denied remotely' };
  if (meta.data.job) return { allowed: false, reason: 'Job action denied remotely' };
  if (meta.data.danger && !policy.allowDanger) return { allowed: false, reason: 'Dangerous action denied remotely' };
  if (kind === 'subscription' && meta.data.deviceForbidden) {
    return { allowed: false, reason: 'Device-forbidden subscription denied remotely' };
  }
  return { allowed: true };
}

/** Mirrors the subset of `checkRemotePolicy` expressible from a peer's announced policy and action metadata. */
export function isDeniedByRemotePolicy(
  policy: RemotePolicy,
  action: { path: string; danger?: boolean; pageOnly?: boolean; job?: boolean },
): boolean {
  const firstSegment = action.path.split('.')[0] ?? '';
  if (policy.allowModules !== undefined && !policy.allowModules.includes(firstSegment)) return true;
  if (policy.denyActions.includes(action.path)) return true;
  if (action.pageOnly) return true;
  if (action.job) return true;
  if (action.danger && !policy.allowDanger) return true;
  return false;
}

/** Collects `capability:<name>` values declared on enabled per-action procedures so secondary advertises them in hello. */
export function listActionCapabilities(
  appRouter: AnyRouter,
  isModuleEnabled: (moduleName: string) => boolean,
): string[] {
  const result = new Set<string>();
  for (const [path, procedure] of Object.entries<unknown>(appRouter._def.procedures)) {
    const modName = path.split('.')[0] ?? '';
    if (!isModuleEnabled(modName) || !isProcedure(procedure)) continue;
    const meta = remoteMetaSchema.safeParse(procedure._def.meta);
    if (meta.success && meta.data.runsOn?.startsWith('capability:')) {
      result.add(meta.data.runsOn.slice('capability:'.length));
    }
  }
  return [...result];
}
