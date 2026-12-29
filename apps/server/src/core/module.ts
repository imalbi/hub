import type { Pill } from './pill.ts';
import type { PersonalData } from './module-states.ts';
import type { MergeRule } from './replica-merge.ts';
import type { AnyProcedure, AnyRouter } from '@trpc/server';
import { createCapabilityRegistry, type CapabilityRegistry } from './capabilities.ts';
export {
  createCapabilityRegistry,
  LlmUnavailableError,
  type CapabilityMap,
  type CapabilityRegistry,
  type BriefSourceCapability,
  type BriefSourceItem,
  type CalendarCapability,
  type LinkedEventFields,
  type LinkedChange,
  type OwnerTimedEvent,
  type LlmCapability,
  type LlmChatInput,
  type LlmChatResult,
  type LlmChatStreamInput,
  type LlmLane,
  type LlmLanes,
  type LlmOptions,
  type LlmResolvedLane,
  type NewMailEvent,
  type PeopleCapability,
  type PersonEvent,
  type PersonRecord,
  type MailAccount,
  type MailAddress,
  type MailCapability,
  type MailMessage,
  type MailThreadAnswer,
  type MailThreadEntry,
  type MailThreadView,
} from './capabilities.ts';
import type { FastifyInstance, FastifyBaseLogger } from 'fastify';
export type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.ts';
import type { Run } from './exec.ts';
import type { TrackJobFn } from './jobs.ts';
import type { LocalEngineMemorySource } from './local-engine-memory.ts';
export type { TrackJobFn, TrackedJob } from './jobs.ts';
export const noopTrackJob: TrackJobFn = () => ({ id: crypto.randomUUID(), log: () => {}, finish: () => {} });
import type { SeedScheduleSpec } from './scheduler.ts';
export type { SeedScheduleSpec } from './scheduler.ts';
export type SeedScheduleFn = (action: string, spec: SeedScheduleSpec) => void;
export const noopSeedSchedule: SeedScheduleFn = () => {};
import type { FocusHistory } from './focus-history.ts';
import type { InboxItem, InboxUndo, ModuleInboxWriteInput, ModuleInboxWriter } from './inbox.ts';
export type { InboxItem, InboxUndo, ModuleInboxWriteInput, ModuleInboxWriter };
export const noopInbox: ModuleInboxWriter = {
  write: () => null,
  resolveByDedupeKey: () => null,
  reopenByDedupeKey: () => null,
};
import type { CoreConfig, NodeRole } from './config-schema.ts';
import type { LlmGate } from './llm-gate.ts';
import type { DesktopNotification } from './node-protocol.ts';
import type { ThemeValues } from './theme-values.ts';
import { toolNameSchema } from './tool-name.ts';
export { CloudLimiterError } from './cloud-limiter.ts';
export { default as PQueue } from 'p-queue';
export {
  LlmHttpError,
  type LlmMessage,
  type LlmTool,
  type LlmToolCall,
  type ReasoningEffort,
  type ReasoningEffort as LlmReasoningEffort,
} from './llm-http.ts';

export type DesktopNotify = (notification: DesktopNotification) => boolean;
export type RemoteCaelestia = {
  get: () => ThemeValues | null;
  subscribe: (listener: () => void) => () => void;
};

export type ModuleRunsOn = 'any' | 'primary' | `capability:${string}`;

/**
 * Whether a module runs fully on this node: on `primary` capability-bound modules stay off without a peer, while on
 * `secondary` only `any` and `capability:*` modules run normally (others are skipped or trimmed to capability actions).
 */
export function runsOnNode(runsOn: ModuleRunsOn | undefined, role: NodeRole) {
  if (role === 'secondary') return runsOn === 'any' || Boolean(runsOn?.startsWith('capability:'));
  return !(role === 'primary' && runsOn?.startsWith('capability:'));
}

/** Strips scheduling, inbox and capability registration hooks when probing modules on a secondary. */
export function inertSecondaryDeps<
  T extends Omit<DiscoveredDeps, 'inbox' | 'seedSchedule' | 'trackJob'> &
    Partial<Pick<DiscoveredDeps, 'inbox' | 'seedSchedule' | 'trackJob'>>,
>(deps: T) {
  const copy = { ...deps };
  delete copy.onCapability;
  return {
    ...copy,
    capabilities: createCapabilityRegistry(),
    trackJob: deps.trackJob ?? noopTrackJob,
    seedSchedule: noopSeedSchedule,
    inbox: noopInbox,
  };
}

export type WakeTarget = { mac: string; broadcast: string };
export type WakeTargets = Readonly<Record<string, WakeTarget>>;
export type SendUdp = (packet: Uint8Array, port: number, address: string) => Promise<void>;

export type BriefHours = {
  sunday: number;
  monday: number;
  tuesday: number;
  wednesday: number;
  thursday: number;
  friday: number;
  saturday: number;
};

export type ModuleCreateDeps = Omit<DiscoveredDeps, 'capabilities' | 'trackJob' | 'seedSchedule' | 'inbox'> & {
  capabilities?: CapabilityRegistry;
  trackJob?: TrackJobFn;
  seedSchedule?: SeedScheduleFn;
  inbox?: ModuleInboxWriter;
  db?: Db;
  config: unknown;
};

export const MAX_SPECIALIST_CONTEXT_CHARS = 40_000;
const specialistMaxContextCharsSchema = z.number().int().positive().max(MAX_SPECIALIST_CONTEXT_CHARS);

export type ModuleSpecialistSpec<D = ModuleCreateDeps> = {
  description: string;
  prompt: string;
  context?: (deps: D) => string | Promise<string>;
  /** Short display name for the inbox thread; defaults to the module name. */
  label?: string;
  /** False keeps the specialist out of the chat picker; defaults to true. */
  chat?: boolean;
  /** Optional ceiling for the specialist context summary, at most 40,000 characters. */
  maxContextChars?: number;
  /** Which requests of the general chat to pass here, in English for the model, e.g. "questions about ...". */
  handoff?: string;
};

export type RegisteredSpecialist = {
  name: string;
  description: string;
  prompt: string;
  context?: () => string | Promise<string>;
  label?: string;
  chat?: boolean;
  maxContextChars?: number;
  handoff?: string;
};

/** What a discovered (private or example) module gets: never the core database. */
export type DiscoveredDeps = {
  run: Run;
  fetch: typeof fetch;
  log: FastifyBaseLogger;
  /** Shared with the layout module; only successfully created modules add zones. */
  zones: Set<string>;
  focusHistory: FocusHistory;
  capabilities: CapabilityRegistry;
  trackJob: TrackJobFn;
  seedSchedule: SeedScheduleFn;
  inbox: ModuleInboxWriter;
  briefHours?: BriefHours;
  /** False in the e2e fake: the Brief neither runs its timers nor writes Inbox rows, so unread badges stay put. */
  briefDelivery?: boolean;
  llmConfig?: CoreConfig['assistant'] | (() => CoreConfig['assistant']);
  llmGate?: LlmGate;
  nodeRole?: NodeRole;
  wakeTargets?: WakeTargets;
  sendUdp?: SendUdp;
  desktopNotify: DesktopNotify;
  /** The line in the desktop bar's pill; null takes it away. */
  showPill?: (pill: Pill | null) => void;
  remoteCaelestia?: RemoteCaelestia;
  localEngineMemory?: LocalEngineMemorySource;
  onCapability?: (capability: string, listener: () => void) => () => void;
  invokeAction?: (action: string, input?: unknown) => Promise<unknown>;
  /** The owner closed this module (or action) to Hub's own model calls: leave its data out of the prompt. */
  isClosedToAssistant?: (target: string) => boolean;
  reportToPrimary?: (action: string, input?: unknown) => boolean;
};
/** What a public module gets: the discovered deps plus the core database. */
export type ModuleDeps = DiscoveredDeps & { db: Db };
export type SearchRow = {
  id: string;
  title: string;
  text: string;
  /** Optional local calendar day `YYYY-MM-DD`. */
  day?: string | null;
  href: string;
};
export type ModuleSearchSource = {
  /** Cheap change token; skips `rows` when unchanged since the last refresh. */
  version?: () => string | number | Promise<string | number>;
  /** Every searchable row currently owned by this module. */
  rows: () => readonly SearchRow[] | Promise<readonly SearchRow[]>;
};
export type ModuleInstance = {
  router: AnyRouter | AnyProcedure;
  close?: () => void | Promise<void>;
  routes?: (scope: FastifyInstance) => void;
  /**
   * Routes under `/m/<module>/key/` for a caller that is no paired device (an Apple Shortcut). Hub checks only the
   * origin there: the module must check its own key before anything else, and never read or list the owner's data.
   */
  keyRoutes?: (scope: FastifyInstance) => void;
  search?: ModuleSearchSource;
};
export type ModuleDefinition = {
  name: string;
  config?: z.ZodType;
  settingsSchema?: z.ZodType;
  zones?: readonly string[];
  provides?: readonly string[];
  requires?: readonly string[];
  optional?: Record<string, string>;
  tools?: readonly string[];
  runsOn?: ModuleRunsOn;
  setupNote?: (config: unknown) => string | undefined;
  benefit?: string;
  personalData?: PersonalData;
  specialist?: ModuleSpecialistSpec;
  migrations?: string;
  mergeRules?: Readonly<Record<string, MergeRule>>;
  create: (deps: ModuleDeps & { config: unknown }) => ModuleInstance;
};

/**
 * `migrations` (absolute path of the module's own Drizzle folder, public and discovered modules) gives the module its own
 * SQLite file as `deps.db`; `coreDb: true` (public modules only, discovery
 * refuses it) gives the core one; a module that declares neither has no `db` at all.
 */
export function defineModule<
  const N extends string,
  S extends z.ZodType = z.ZodUndefined,
  R extends ModuleInstance = ModuleInstance,
  M extends string | undefined = undefined,
  C extends true | undefined = undefined,
>(definition: {
  name: N;
  config?: S;
  /**
   * What Impostazioni draws its form from and validates a save with, when it differs from `config`: a module that
   * accepts any slice and parses it strictly inside `create` (so a bad one leaves it loaded) names the strict schema here.
   */
  settingsSchema?: z.ZodType;
  zones?: readonly string[];
  provides?: readonly string[];
  requires?: readonly string[];
  optional?: Record<string, string>;
  /** Plain program names this module expects in PATH on the node where it runs. */
  tools?: readonly string[];
  runsOn?: ModuleRunsOn;
  /** Impostazioni shows this note in the module's row while it is on and still unusable (Italian text, like a schema `title`). */
  setupNote?: (config: unknown) => string | undefined;
  /** Short Italian noun phrase describing what the module gives, no final full stop. */
  benefit?: string;
  /** The owner's data this module keeps, for Impostazioni > Privacy (Italian). Fields marked `privacy: true` go there too. */
  personalData?: PersonalData;
  specialist?: ModuleSpecialistSpec<
    DiscoveredDeps &
      (NoInfer<M> extends string ? { db: Db } : NoInfer<C> extends true ? { db: Db } : unknown) & {
        config: z.output<NoInfer<S>>;
      }
  >;
  migrations?: M;
  coreDb?: C;
  /** Per-table merge rules for the module's own database when returning from fallback. */
  mergeRules?: Readonly<Record<string, MergeRule>>;
  create: (
    deps: DiscoveredDeps &
      (M extends string ? { db: Db } : C extends true ? { db: Db } : unknown) & {
        config: z.output<S>;
      },
  ) => R;
}) {
  if (definition.tools !== undefined) z.array(toolNameSchema).parse(definition.tools);
  const specialistDef = definition.specialist;
  if (specialistDef?.maxContextChars !== undefined) {
    specialistMaxContextCharsSchema.parse(specialistDef.maxContextChars);
  }
  const specialistContext = specialistDef?.context;
  const specialist: ModuleSpecialistSpec | undefined = specialistDef
    ? {
        description: specialistDef.description,
        prompt: specialistDef.prompt,
        label: specialistDef.label,
        chat: specialistDef.chat,
        ...(specialistDef.maxContextChars !== undefined ? { maxContextChars: specialistDef.maxContextChars } : {}),
        ...(specialistDef.handoff !== undefined ? { handoff: specialistDef.handoff } : {}),
        ...(specialistContext
          ? {
              context(deps: ModuleCreateDeps) {
                const config = (definition.config ?? z.undefined()).parse(deps.config);
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Conditional deps and parsed config are promised by the signature.
                return specialistContext({
                  ...deps,
                  config,
                  capabilities: deps.capabilities ?? createCapabilityRegistry(),
                  trackJob: deps.trackJob ?? noopTrackJob,
                  seedSchedule: deps.seedSchedule ?? noopSeedSchedule,
                  inbox: deps.inbox ?? noopInbox,
                } as Parameters<typeof definition.create>[0]);
              },
            }
          : {}),
      }
    : undefined;

  return {
    ...definition,
    specialist,
    create(deps: ModuleCreateDeps): R {
      const config = (definition.config ?? z.undefined()).parse(deps.config);
      // The factory's parameter is conditional on `migrations`/`coreDb`, and its config type is the schema's output:
      // the schema just parsed it, and the caller passes `db` exactly when the definition declared one of the two.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Conditional deps and parsed config are promised by the signature.
      return definition.create({
        ...deps,
        config,
        capabilities: deps.capabilities ?? createCapabilityRegistry(),
        trackJob: deps.trackJob ?? noopTrackJob,
        seedSchedule: deps.seedSchedule ?? noopSeedSchedule,
        inbox: deps.inbox ?? noopInbox,
      } as Parameters<typeof definition.create>[0]);
    },
  };
}

export function moduleConfigShape<const T extends readonly ModuleDefinition[]>(modules: T) {
  type Shape = {
    [M in T[number] as NonNullable<M['config']> extends z.ZodUndefined ? never : M['name']]: NonNullable<M['config']>;
  };
  // fromEntries loses the literal-name/schema correlation, preserved by the mapped type.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object entries erase mapped literal keys. // guard-private: allow Lint rule name, not a token
  return Object.fromEntries(modules.filter((m) => m.config).map((m) => [m.name, m.config])) as Shape;
}

// A private module cannot resolve `zod` or `@trpc/server` from its own folder: both come from here.
export { TRPCError } from '@trpc/server';
export { errorReason, invalidGitUrl, isPeerOffline, peerOffline, receivedError, type ErrorReason } from './errors.ts';
export { PinnedHttpError, pinnedRequest, type PinnedResponse, type PinnedTarget } from './pinned-http.ts';
export { z };
export type { PersonalData };

export { localDay } from './day.ts';
export { isClosedToCaller, isHiddenFromReader } from './agent-privacy.ts';
