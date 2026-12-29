/* oxlint-disable no-underscore-dangle -- tRPC exposes procedures, inputs and metadata through _def. */
import { EventEmitter, on } from 'node:events';
import { TRPCError, type AnyProcedure, type AnyRouter } from '@trpc/server';
import { z } from 'zod';
import type { Client } from './auth.ts';
import { createCapabilityRegistry } from './capabilities.ts';
import { noopInbox, noopSeedSchedule, noopTrackJob, type ModuleDefinition, type ModuleDeps } from './module.ts';
import type { NodeHub } from './node-hub.ts';
import type { ForwardedCaller } from './node-protocol.ts';
import { capabilityRunsOnSchema } from './remote-policy.ts';
import { protectedProcedure, router, type ActionMeta } from './trpc.ts';

const FAST_TIMEOUT_MS = 4_000;
const SLOW_TIMEOUT_MS = 10_000;
const FAST_TIMEOUT_MODULES = new Set(['audio', 'media', 'system']);

const actionMetaSchema = z.object({
  label: z.string().optional(),
  description: z.string().optional(),
  danger: z.boolean().optional(),
  deviceForbidden: z.boolean().optional(),
  pageOnly: z.boolean().optional(),
  palette: z.boolean().optional(),
  assistantRead: z.boolean().optional(),
  schedulable: z.boolean().optional(),
  runsOn: capabilityRunsOnSchema.optional(),
  job: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
});

type ProxyTree = { [key: string]: AnyProcedure | ProxyTree };

/** Returns the RPC timeout budget in ms for a dotted tRPC action path. */
export function timeoutFor(path: string): number {
  const moduleName = path.split('.')[0] ?? '';
  return FAST_TIMEOUT_MODULES.has(moduleName) ? FAST_TIMEOUT_MS : SLOW_TIMEOUT_MS;
}

/** Translates a primary client identity into the forwarded caller descriptor sent over the node link. */
export function mapPrimaryCaller(client: Client): ForwardedCaller {
  if (client.kind === 'loopback') return { kind: 'owner' };
  if (client.kind === 'device') {
    return client.scope === 'owner-desk' ? { kind: 'owner' } : { kind: 'device', scope: 'deck' };
  }
  if (client.kind === 'agent') return { kind: 'agent', name: client.name };
  throw new TRPCError({ code: 'UNAUTHORIZED' });
}

function isProcedure(value: unknown): value is AnyProcedure {
  return typeof value === 'function' && '_def' in value;
}

function isProxyTree(value: AnyProcedure | ProxyTree | undefined): value is ProxyTree {
  return value !== undefined && typeof value === 'object';
}

export function applyMeta(rawMeta: unknown) {
  const parsed = actionMetaSchema.safeParse(rawMeta);
  if (!parsed.success) return { proc: protectedProcedure, timeoutMs: undefined, deviceForbidden: false };
  const {
    label,
    description,
    danger,
    deviceForbidden,
    pageOnly,
    palette,
    assistantRead,
    schedulable,
    runsOn,
    job,
    timeoutMs,
  } = parsed.data;
  const shared: Omit<ActionMeta, 'label' | 'description'> & { label?: never; description?: never } = {
    ...(danger !== undefined && { danger }),
    ...(deviceForbidden !== undefined && { deviceForbidden }),
    ...(pageOnly !== undefined && { pageOnly }),
    ...(palette !== undefined && { palette }),
    ...(assistantRead !== undefined && { assistantRead }),
    ...(schedulable !== undefined && { schedulable }),
    ...(runsOn !== undefined && { runsOn }),
    ...(job !== undefined && { job }),
    ...(timeoutMs !== undefined && { timeoutMs }),
  };
  const proc =
    label !== undefined && description !== undefined
      ? protectedProcedure.meta({ ...shared, label, description })
      : protectedProcedure.meta(shared);
  return { proc, timeoutMs, deviceForbidden: Boolean(deviceForbidden) };
}

/** Shares one upstream node-link subscription across all primary clients subscribed to a path. */
export function createProxyLiveHub({
  moduleName,
  capability,
  path,
  caller,
  nodeHub,
}: {
  moduleName: string;
  capability?: string;
  path: string;
  caller?: ForwardedCaller;
  nodeHub: NodeHub;
}) {
  const events = new EventEmitter();
  let subscribers = 0;
  let hasLatest = false;
  let latestValue: unknown;
  let stopUpstream: (() => void) | null = null;

  async function* subscribe(signal?: AbortSignal): AsyncGenerator<unknown, void> {
    if (signal?.aborted) return;
    const initial = hasLatest ? { value: latestValue } : null;
    const changes = on(events, 'data', { signal });
    subscribers += 1;
    if (subscribers === 1) {
      stopUpstream = nodeHub.openSubscription({
        moduleName,
        capability,
        path,
        caller,
        onData: (data) => {
          latestValue = data;
          hasLatest = true;
          events.emit('data', data);
        },
        onError: (error) => {
          if (events.listenerCount('error') > 0) events.emit('error', error);
        },
      });
    }
    try {
      if (initial) yield initial.value;
      for await (const [value] of changes) {
        yield value;
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      throw error;
    } finally {
      void changes.return?.();
      subscribers -= 1;
      if (subscribers === 0) {
        hasLatest = false;
        latestValue = undefined;
        const stop = stopUpstream;
        stopUpstream = null;
        stop?.();
      }
    }
  }

  return { subscribe };
}

function buildProxyProcedure(
  moduleName: string,
  capability: string | undefined,
  fullPath: string,
  procedure: AnyProcedure,
  nodeHub: NodeHub,
): AnyProcedure | null {
  const kind = procedure._def.type;
  const { proc, timeoutMs, deviceForbidden } = applyMeta(procedure._def.meta);
  const zodInputs = procedure._def.inputs.filter((parser): parser is z.ZodType => parser instanceof z.ZodType);

  if (kind === 'subscription') {
    const liveHub = createProxyLiveHub({ moduleName, capability, path: fullPath, nodeHub });
    if (zodInputs.length === 0) {
      return proc.subscription(({ signal }) => liveHub.subscribe(signal));
    }
    const combinedInput = zodInputs.reduce((acc, next) => acc.and(next));
    return proc.input(combinedInput).subscription(({ signal }) => liveHub.subscribe(signal));
  }
  if (kind !== 'query' && kind !== 'mutation') return null;

  const forward = async (client: Client, input: unknown) => {
    try {
      return await nodeHub.request({
        moduleName,
        capability,
        path: fullPath,
        kind,
        input,
        caller: mapPrimaryCaller(client),
        timeoutMs: timeoutMs ?? timeoutFor(fullPath),
      });
    } catch (error) {
      // Do not leak peer-offline state to a deck caller on a deviceForbidden action; let online calls still validate on secondary.
      if (
        deviceForbidden &&
        client.kind === 'device' &&
        client.scope !== 'owner-desk' &&
        error instanceof TRPCError &&
        error.code === 'PRECONDITION_FAILED'
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the PC can do this' });
      }
      throw error;
    }
  };

  if (zodInputs.length === 0) {
    return kind === 'query'
      ? proc.query(({ ctx }) => forward(ctx.client, undefined))
      : proc.mutation(({ ctx }) => forward(ctx.client, undefined));
  }

  // Merge stacked parsers into one ZodType so TS resolves a single `.input()` call without `as` casts.
  const combinedInput = zodInputs.reduce((acc, next) => acc.and(next));
  return kind === 'query'
    ? proc.input(combinedInput).query(({ ctx, input }) => forward(ctx.client, input))
    : proc.input(combinedInput).mutation(({ ctx, input }) => forward(ctx.client, input));
}

function setNestedProcedure(tree: ProxyTree, segments: readonly string[], proc: AnyProcedure) {
  let cursor = tree;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const key = segments[i];
    if (!key) continue;
    const existing = cursor[key];
    if (isProxyTree(existing)) {
      cursor = existing;
      continue;
    }
    const branch: ProxyTree = {};
    cursor[key] = branch;
    cursor = branch;
  }
  const leaf = segments[segments.length - 1];
  if (leaf) cursor[leaf] = proc;
}

/** Instantiates a module purely to inspect its router structure, then replaces handlers with node-link proxies. */
export function createProxyRouter(
  definition: ModuleDefinition,
  {
    deps,
    configSlice,
    wakeTargets,
    nodeHub,
  }: {
    deps: ModuleDeps;
    configSlice: unknown;
    wakeTargets: Record<string, { mac: string; broadcast: string }>;
    nodeHub: NodeHub;
  },
): AnyRouter {
  const capability = definition.runsOn?.startsWith('capability:')
    ? definition.runsOn.slice('capability:'.length)
    : undefined;

  const inertInstance = definition.create({
    db: deps.db,
    run: async () => ({ stdout: '', stderr: '', code: -1 }),
    fetch: () => Promise.reject(new Error('Inert proxy fetch')),
    log: deps.log,
    zones: new Set(),
    focusHistory: deps.focusHistory,
    capabilities: createCapabilityRegistry(),
    trackJob: noopTrackJob,
    seedSchedule: noopSeedSchedule,
    inbox: noopInbox,
    desktopNotify: () => false,
    wakeTargets,
    config: configSlice,
  });

  const proxied = proxyModuleRouter(definition.name, capability, inertInstance.router, nodeHub);
  void inertInstance.close?.();
  return proxied;
}

/** Forwards every procedure of an inert module router to the node holding `capability`. */
export function proxyModuleRouter(
  moduleName: string,
  capability: string | undefined,
  inertRouter: AnyRouter | AnyProcedure,
  nodeHub: NodeHub,
): AnyRouter {
  const tree: ProxyTree = {};
  if (!('procedures' in inertRouter._def)) return router(tree);
  for (const [relPath, procedure] of Object.entries<unknown>(inertRouter._def.procedures)) {
    if (!isProcedure(procedure)) continue;
    const built = buildProxyProcedure(moduleName, capability, `${moduleName}.${relPath}`, procedure, nodeHub);
    if (built) setNestedProcedure(tree, relPath.split('.'), built);
  }
  return router(tree);
}

/** Replaces only procedures marked with `meta.runsOn: 'capability:<name>'` inside a primary-local module router. */
export function wrapCapabilityActions<T extends AnyRouter | AnyProcedure>(
  moduleName: string,
  localRouter: T,
  nodeHub: NodeHub,
): T | AnyRouter {
  if (!('_def' in localRouter) || !('procedures' in localRouter._def)) return localRouter;
  const entries = Object.entries<unknown>(localRouter._def.procedures);
  const hasCapabilityAction = entries.some(([, proc]) => {
    if (!isProcedure(proc)) return false;
    const parsed = actionMetaSchema.safeParse(proc._def.meta);
    return parsed.success && Boolean(parsed.data.runsOn?.startsWith('capability:'));
  });
  if (!hasCapabilityAction) return localRouter;

  const tree: ProxyTree = {};
  for (const [relPath, procedure] of entries) {
    if (!isProcedure(procedure)) continue;
    const parsed = actionMetaSchema.safeParse(procedure._def.meta);
    const runsOn = parsed.success ? parsed.data.runsOn : undefined;
    if (runsOn?.startsWith('capability:')) {
      const capability = runsOn.slice('capability:'.length);
      const built = buildProxyProcedure(moduleName, capability, `${moduleName}.${relPath}`, procedure, nodeHub);
      if (built) setNestedProcedure(tree, relPath.split('.'), built);
      continue;
    }
    setNestedProcedure(tree, relPath.split('.'), procedure);
  }
  return router(tree);
}

/** Keeps only procedures marked with `meta.runsOn: 'capability:<name>'` inside a secondary-trimmed module router. */
export function trimCapabilityRouter(localRouter: AnyRouter | AnyProcedure): AnyRouter | null {
  if (!('_def' in localRouter) || !('procedures' in localRouter._def)) return null;
  const tree: ProxyTree = {};
  let kept = 0;
  for (const [relPath, procedure] of Object.entries<unknown>(localRouter._def.procedures)) {
    if (!isProcedure(procedure)) continue;
    const parsed = actionMetaSchema.safeParse(procedure._def.meta);
    if (!parsed.success || !parsed.data.runsOn?.startsWith('capability:')) continue;
    setNestedProcedure(tree, relPath.split('.'), procedure);
    kept += 1;
  }
  return kept > 0 ? router(tree) : null;
}
