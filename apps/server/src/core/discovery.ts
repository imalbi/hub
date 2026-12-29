import { readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { moduleDbPath, openDatabase, type Db } from '../db/index.ts';
import type { TrackJobFn } from './jobs.ts';
import type { NodeRole } from './config-schema.ts';
import {
  inertSecondaryDeps,
  noopInbox,
  noopSeedSchedule,
  noopTrackJob,
  runsOnNode,
  type ModuleRunsOn,
  type ModuleSpecialistSpec,
  type RegisteredSpecialist,
  type SeedScheduleFn,
  MAX_SPECIALIST_CONTEXT_CHARS,
} from './module.ts';
import { scopeInboxWriter, type InboxWriter } from './inbox.ts';
import { createCapabilityRegistry } from './capabilities.ts';
import type { NodeHub } from './node-hub.ts';
import { proxyModuleRouter, trimCapabilityRouter } from './node-proxy.ts';
import { router } from './trpc.ts';
import type { DiscoveredDeps, ModuleInstance } from './module.ts';
import { configSchemaOf, type ModuleInfo, type ModuleStates } from './module-states.ts';
import { findMissingTools, hasToolInPath, type ToolLookup } from './module-tools.ts';
import type { MergeRule } from './replica-merge.ts';
import { toolNameSchema } from './tool-name.ts';

// Only this server discovery point may load private or installed module source paths.
export const hubRoot = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');
export const privateRoot = fileURLToPath(new URL('../../../../modules.local/', import.meta.url)); // guard-private: allow Private module discovery
export const installedRoot = fileURLToPath(new URL('../../../../modules.installed/', import.meta.url));
export const reposRoot = fileURLToPath(new URL('../../../../modules.repos/', import.meta.url));
export const defaultModuleRoots = [privateRoot, installedRoot] as const;
const exampleRoot = fileURLToPath(new URL('../../../../modules.example/', import.meta.url));
export const moduleNameSchema = z
  .string()
  .regex(/^[a-z][a-z\d-]{0,39}$/)
  .refine((value) => !['then', 'call', 'apply', '__proto__', 'constructor', 'prototype'].includes(value));

const mergeRuleSchema = z.strictObject({
  ignore: z.boolean().optional(),
  serverWins: z.boolean().optional(),
  skipColumns: z.array(z.string().min(1)).optional(),
  renumber: z.boolean().optional(),
});

// `db` is the module's own database, present only when it declared `migrations`; never the core one.
type DiscoveredCreate = (deps: DiscoveredDeps & { db?: Db; config: unknown }) => ModuleInstance;
const definitionSchema = z.object({
  name: moduleNameSchema,
  config: z.custom<z.ZodType>((value) => value instanceof z.ZodType).optional(),
  settingsSchema: z.custom<z.ZodType>((value) => value instanceof z.ZodType).optional(),
  zones: z.array(moduleNameSchema).optional(),
  provides: z.array(moduleNameSchema).optional(),
  requires: z.array(moduleNameSchema).optional(),
  optional: z.record(moduleNameSchema, z.string().min(1)).optional(),
  tools: z.array(toolNameSchema).optional(),
  runsOn: z
    .union([
      z.literal('any'),
      z.literal('primary'),
      z.custom<`capability:${string}`>(
        (value) => typeof value === 'string' && /^capability:[a-z][a-z\d-]{0,39}$/.test(value),
      ),
    ])
    .optional() satisfies z.ZodType<ModuleRunsOn | undefined>,
  setupNote: z.custom<NonNullable<ModuleInfo['setupNote']>>((value) => typeof value === 'function').optional(),
  benefit: z.string().trim().min(1).max(200).optional(),
  personalData: z
    .object({ label: z.string().trim().min(1).max(60), holds: z.string().trim().min(1).max(200) })
    .optional(),
  specialist: z
    .object({
      description: z.string().trim().min(1).max(160),
      prompt: z.string().trim().min(1).max(4000),
      context: z
        .custom<NonNullable<ModuleSpecialistSpec['context']>>((value) => typeof value === 'function')
        .optional(),
      label: z.string().trim().min(1).max(160).optional(),
      chat: z.boolean().optional(),
      maxContextChars: z.number().int().positive().max(MAX_SPECIALIST_CONTEXT_CHARS).optional(),
      handoff: z.string().trim().min(1).max(300).optional(),
    })
    .optional(),
  // A relative path would resolve against the server's working directory.
  migrations: z.string().refine(isAbsolute).optional(),
  mergeRules: z.record(z.string().min(1), mergeRuleSchema).optional(),
  // Public modules only: a discovered module asking for the core database is refused, not served.
  coreDb: z.never().optional(),
  create: z.custom<DiscoveredCreate>((value) => typeof value === 'function'),
});
const instanceSchema = z.object({
  // tRPC validates the exact record when composing it; reject non-router exports here too.
  router: z.custom<ModuleInstance['router']>(
    (value) => typeof value === 'object' && value !== null && '_def' in value && 'createCaller' in value,
  ),
  routes: z.custom<NonNullable<ModuleInstance['routes']>>((value) => typeof value === 'function').optional(),
  keyRoutes: z.custom<NonNullable<ModuleInstance['keyRoutes']>>((value) => typeof value === 'function').optional(),
  close: z.custom<NonNullable<ModuleInstance['close']>>((value) => typeof value === 'function').optional(),
  search: z
    .object({
      version: z
        .custom<NonNullable<NonNullable<ModuleInstance['search']>['version']>>((value) => typeof value === 'function')
        .optional(),
      rows: z.custom<NonNullable<ModuleInstance['search']>['rows']>((value) => typeof value === 'function'),
    })
    .optional(),
});

export async function discoverModules({
  roots = defaultModuleRoots,
  examples = false,
  onlyModules,
  reserved,
  deps,
  dbPath,
  config,
  onClose,
  states,
  off = [],
  role = 'standalone',
  onDb,
  onRoutes,
  available = [],
  remoteNodes,
  onRunsOn,
  onMergeRules,
  inbox,
  onSpecialist,
  onSearch,
  hasTool = hasToolInPath,
}: {
  roots?: readonly string[];
  examples?: boolean;
  /** Folder names to load; unset loads every folder. Only tests set it, so a broken sibling module cannot fail them. */
  onlyModules?: readonly string[];
  reserved: readonly string[];
  deps: Omit<DiscoveredDeps, 'trackJob' | 'seedSchedule' | 'inbox'> & {
    trackJob?: TrackJobFn;
    seedSchedule?: SeedScheduleFn;
  };
  /** The core database path: module databases live next to it. */
  dbPath: string;
  config: Record<string, unknown>;
  onClose: (close: NonNullable<ModuleInstance['close']>) => void;
  /** Receives one entry per module found: on, off (named in `off` or bound to another node, never created) or failed. */
  states?: ModuleStates;
  off?: readonly string[];
  role?: NodeRole;
  /** Gets each discovered module's own open database (never the core one) with its name. */
  onDb?: (name: string, db: DatabaseSync) => void;
  onRoutes?: (name: string, instance: Pick<ModuleInstance, 'routes' | 'keyRoutes'>) => void;
  available?: readonly string[];
  /** Set on a primary with paired nodes: a module bound to a node capability is forwarded there instead of turned off. */
  remoteNodes?: NodeHub;
  /** Gets each parsed module's placement, so a secondary knows which discovered modules the primary may call. */
  onRunsOn?: (name: string, runsOn: ModuleRunsOn) => void;
  /** Gets each parsed module's per-table fallback merge rules. */
  onMergeRules?: (name: string, rules: Readonly<Record<string, MergeRule>>) => void;
  inbox?: InboxWriter;
  onSpecialist?: (specialist: RegisteredSpecialist) => void;
  onSearch?: (name: string, source: NonNullable<ModuleInstance['search']>) => void;
  hasTool?: ToolLookup;
}) {
  const routers: Record<string, ModuleInstance['router']> = {};
  const names = new Set(reserved);
  const folderNames = new Set<string>();
  type Candidate = {
    folder: string;
    definition: z.infer<typeof definitionSchema>;
    info: Omit<ModuleInfo, 'status'>;
  };
  const candidates: Candidate[] = [];
  function fail(folder: string, info?: Omit<ModuleInfo, 'status'>) {
    const name = info?.name ?? folder;
    if (!states?.get(name))
      states?.set({ kind: 'private', configPath: ['modules', name], ...info, name, status: 'failed' });
    // Import/config errors can contain personal source or values; log only the folder.
    deps.log.warn({ module: folder }, 'Module skipped: invalid definition, configuration or factory');
  }
  for (const root of [...roots, ...(examples ? [exampleRoot] : [])]) {
    const folders = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
        deps.log.warn('Module directory could not be read');
      return [];
    });
    for (const folder of folders
      // Only folders that can be module names: the private root may hold its own `.git` and other tool folders.
      .filter((entry) => entry.isDirectory() && moduleNameSchema.safeParse(entry.name).success)
      .filter((entry) => !onlyModules || onlyModules.includes(entry.name))
      .toSorted((a, b) => a.name.localeCompare(b.name))) {
      // Filled as soon as the definition parses, so a module that fails later still has its schema in settings.
      let info: Omit<ModuleInfo, 'status'> | undefined;
      try {
        // Earlier roots own their folders even when import, configuration or creation fails.
        if (folderNames.has(folder.name)) throw new Error('Duplicate module folder');
        folderNames.add(folder.name);
        const imported: unknown = await import(pathToFileURL(join(root, folder.name, 'server.ts')).href);
        const { default: definition } = z.object({ default: definitionSchema }).parse(imported);
        if (names.has(definition.name)) throw new Error('Duplicate module name');
        names.add(definition.name);
        info = {
          name: definition.name,
          kind: 'private',
          schema: configSchemaOf(definition.settingsSchema ?? definition.config),
          configPath: ['modules', definition.name],
          setupNote: definition.setupNote,
          benefit: definition.benefit,
          provides: definition.provides,
          requires: definition.requires,
          optional: definition.optional,
          personalData: definition.personalData,
        };
        // Importing reads the definition only; `create` (database, timers, routes) never runs for an off module.
        if (definition.runsOn) onRunsOn?.(definition.name, definition.runsOn);
        if (definition.mergeRules) onMergeRules?.(definition.name, definition.mergeRules);
        if (off.includes(definition.name)) {
          states?.set({ ...info, status: 'off' });
          continue;
        }
        if (!runsOnNode(definition.runsOn, role)) {
          if (role === 'secondary') {
            if (definition.runsOn === 'primary') {
              states?.set({ ...info, status: 'off', reason: 'primary-node' });
              continue;
            }
            // Modules without `runsOn` may still expose individual `capability:*` actions for the primary.
            candidates.push({ folder: folder.name, definition, info });
            continue;
          }
          // A module with its own database keeps data on the primary, so it cannot live wholly on a node.
          if (remoteNodes && definition.runsOn?.startsWith('capability:') && !definition.migrations) {
            routers[definition.name] = remoteRouter(definition, remoteNodes);
            states?.set({ ...info, status: 'on', remote: true, schema: undefined });
          } else states?.set({ ...info, status: 'off', reason: 'other-node' });
          continue;
        }
        candidates.push({ folder: folder.name, definition, info });
      } catch {
        fail(folder.name, info);
      }
    }
  }

  /** Builds the module with inert tools only to read its procedure shapes, then forwards them to the node. */
  function remoteRouter(definition: z.infer<typeof definitionSchema>, nodeHub: NodeHub) {
    const instance = instanceSchema.parse(
      definition.create({
        ...deps,
        run: () => Promise.resolve({ stdout: '', stderr: '', code: -1 }),
        fetch: () => Promise.reject(new Error('Inert proxy fetch')),
        capabilities: createCapabilityRegistry(),
        trackJob: noopTrackJob,
        seedSchedule: noopSeedSchedule,
        inbox: noopInbox,
        config: definition.config?.parse(config[definition.name]),
      }),
    );
    const capability = definition.runsOn?.slice('capability:'.length);
    const proxied = proxyModuleRouter(definition.name, capability, instance.router, nodeHub);
    void instance.close?.();
    return proxied;
  }

  const live = new Set(available);
  const visiting = new Set<string>();
  const finished = new Set<string>();
  const provider = (name: string) =>
    candidates.find((candidate) => candidate.definition.name === name) ??
    candidates.find((candidate) => candidate.definition.provides?.includes(name));
  const satisfied = (name: string) => live.has(name) || deps.capabilities.has(name);

  function dependsOn(candidate: Candidate, name: string, seen = new Set<string>()): boolean {
    if (candidate.definition.name === name) return true;
    if (seen.has(candidate.definition.name)) return false;
    seen.add(candidate.definition.name);
    return (candidate.definition.requires ?? []).some((required) => {
      const dependency = provider(required);
      return dependency ? dependsOn(dependency, name, seen) : false;
    });
  }

  async function initialize(candidate: Candidate): Promise<boolean> {
    const { definition, info, folder } = candidate;
    if (finished.has(definition.name)) return live.has(definition.name);
    if (visiting.has(definition.name)) return false;
    visiting.add(definition.name);
    const trimmedOnly = role === 'secondary' && !runsOnNode(definition.runsOn, role);
    let close: ModuleInstance['close'];
    let db: Db | undefined;
    try {
      if (!trimmedOnly) {
        for (const name of definition.requires ?? []) {
          if (!satisfied(name)) {
            const dependency = provider(name);
            if (!dependency || !(await initialize(dependency)) || !satisfied(name))
              throw new Error('Missing or cyclic module dependency');
          }
        }
        for (const name of Object.keys(definition.optional ?? {})) {
          const dependency = provider(name);
          // An optional edge never makes an otherwise valid hard dependency cycle.
          if (dependency && !dependsOn(dependency, definition.name)) await initialize(dependency);
        }
      }
      const capabilities = createCapabilityRegistry(trimmedOnly ? undefined : deps.capabilities);
      if (!trimmedOnly && definition.provides?.some((name) => deps.capabilities.has(name)))
        throw new Error('Duplicate capability provider');
      if (!trimmedOnly && definition.zones?.some((zone) => deps.zones.has(zone)))
        throw new Error('Duplicate desk zone');
      if (definition.migrations) db = openDatabase(moduleDbPath(dbPath, definition.name), definition.migrations);
      const moduleDeps = trimmedOnly
        ? {
            ...inertSecondaryDeps(deps),
            ...(db && { db }),
            config: definition.config?.parse(config[definition.name]),
          }
        : {
            ...deps,
            capabilities,
            trackJob: deps.trackJob ?? noopTrackJob,
            seedSchedule: deps.seedSchedule ?? noopSeedSchedule,
            inbox: inbox ? scopeInboxWriter(inbox, definition.name) : noopInbox,
            ...(db && { db }),
            config: definition.config?.parse(config[definition.name]),
          };
      const instance = definition.create(moduleDeps);
      close = typeof instance.close === 'function' ? instance.close : undefined;
      const parsed = instanceSchema.parse(instance);
      if (trimmedOnly) {
        const trimmed = trimCapabilityRouter(parsed.router);
        states?.set({ ...info, status: 'off', reason: 'primary-node' });
        if (!trimmed) {
          await close?.();
          db?.$client.close();
          return false;
        }
        routers[definition.name] = trimmed;
        const own = db;
        if (own) {
          onDb?.(definition.name, own.$client);
          onClose(() => own.$client.close());
        }
        if (parsed.close) onClose(parsed.close);
        return false;
      }
      router({ [definition.name]: parsed.router });
      for (const name of definition.provides ?? [])
        if (!capabilities.has(name)) throw new Error('Declared capability was not registered');
      for (const name of capabilities.list())
        if (!deps.capabilities.has(name)) deps.capabilities.register(name, capabilities.get(name));
      onRoutes?.(definition.name, parsed);
      if (parsed.search) onSearch?.(definition.name, parsed.search);
      routers[definition.name] = parsed.router;
      if (definition.specialist) {
        const specContext = definition.specialist.context;
        onSpecialist?.({
          name: definition.name,
          description: definition.specialist.description,
          prompt: definition.specialist.prompt,
          label: definition.specialist.label,
          chat: definition.specialist.chat,
          maxContextChars: definition.specialist.maxContextChars,
          ...(definition.specialist.handoff !== undefined ? { handoff: definition.specialist.handoff } : {}),
          ...(specContext ? { context: () => specContext(moduleDeps) } : {}),
        });
      }
      live.add(definition.name);
      const missingTools = findMissingTools(definition.tools, hasTool);
      for (const tool of missingTools) {
        deps.log.warn({ module: definition.name, tool }, 'Module missing system program');
      }
      states?.set({ ...info, status: 'on', ...(missingTools.length > 0 ? { missingTools } : {}) });
      for (const zone of definition.zones ?? []) deps.zones.add(zone);
      // Fastify runs onClose hooks last in, first out: the database goes first in so it closes after the module's
      // own cleanup, which may still write.
      const own = db;
      if (own) {
        onDb?.(definition.name, own.$client);
        onClose(() => own.$client.close());
      }
      if (parsed.close) onClose(parsed.close);
    } catch {
      try {
        await close?.();
      } catch {
        deps.log.warn('Skipped module cleanup failed');
      }
      db?.$client.close();
      fail(folder, info);
    } finally {
      visiting.delete(definition.name);
      finished.add(definition.name);
    }
    return live.has(definition.name);
  }

  for (const candidate of candidates) await initialize(candidate);
  return routers;
}
