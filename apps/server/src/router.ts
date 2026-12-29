import { createExtraction, startAutoMailExtraction } from './core/extraction.ts';
import { createExtractionAdapter } from './core/extraction-adapter.ts';
import { createExtractionRouter } from './core/extraction-router.ts';
import { createChangesRouter } from './core/changes-router.ts';
import { createNodeHub, type NodeHub } from './core/node-hub.ts';
import { createProxyRouter, trimCapabilityRouter, wrapCapabilityActions } from './core/node-proxy.ts';
import { createNodesRouter } from './core/nodes-router.ts';
import { peers } from './db/schema.ts';
import { coreConfigSchema, type NodeRole } from './core/config-schema.ts';
import type { Config } from './core/config.ts';
import { llmGate } from './core/llm-gate.ts';
import { isClosedToAssistant } from './core/agent-privacy.ts';
/* oxlint-disable no-underscore-dangle -- Compose the existing typed router record with registry discovery. */
import { moduleDbPath, openDatabase } from './db/index.ts';
import { router } from './core/trpc.ts';
import { createRegistryRouter, listActions, validateActionInput } from './core/registry.ts';
import { createScheduler, invokeScheduledAction, type Scheduler } from './core/scheduler.ts';
import { createSchedulesRouter } from './core/schedules-router.ts';
import { createAssistantRouter } from './core/assistant.ts';
import type { ActionRefused } from './core/agent-action.ts';
import { isDeniedByRemotePolicy } from './core/remote-policy.ts';
import { buildCoreContextLines } from './modules/calendar/context.ts';
import { createInbox, createInboxRouter, scopeInboxWriter, type Inbox } from './core/inbox.ts';
import { createPush, createPushRouter, resolveVapidSubject, type PushService } from './core/push.ts';
import { createAssistantHistory } from './core/assistant-history.ts';
import { createPill, createPillRouter } from './core/pill.ts';
import { createVoice, type VoiceDeps } from './core/voice.ts';
import { voiceRuntime } from './core/voice-runtime.ts';
import { forwardToPc } from './core/pc-forward.ts';
import { createVoiceRouter, type RemoteAssistant } from './core/voice-router.ts';
import type { Context } from './core/trpc.ts';
import { createConfirmations } from './core/confirmations.ts';
import { createConfirmationsRouter } from './core/confirmations-router.ts';
import { agentsRouter } from './core/agents-router.ts';
import { createJobRunner } from './core/jobs.ts';
import { createBackup, createBackupRouter, type Backup } from './core/backup.ts';
import type { ReplicaSecondary } from './core/replica-secondary.ts';
import { createJobsRouter } from './core/jobs-router.ts';
import { streamSpawn } from './core/exec.ts';
import { createSearchIndex, type SearchIndex } from './core/search.ts';
import { createSearchRouter, type RemoteSearch } from './core/search-router.ts';
import { createBarRouter, runBarAction, type RemoteBar } from './core/bar-router.ts';
import { BAR_SEARCH_MAX_ROWS, filterSearchBarRows } from './core/node-protocol.ts';
import { createSettingsRouter, createEnabledRouter } from './core/settings-router.ts';
import { createCatalogService, type CatalogService } from './core/catalog.ts';
import { createCatalogRouter } from './core/catalog-router.ts';
import { RESERVED_CORE_NAMES } from './core/catalog-manifest.ts';
import { installedRoot, privateRoot, reposRoot } from './core/discovery.ts';
import {
  inertSecondaryDeps,
  runsOnNode,
  type ModuleDefinition,
  type ModuleDeps,
  type ModuleInstance,
  type RegisteredSpecialist,
} from './core/module.ts';
import { callTRPCProcedure, TRPCError, type AnyRouter } from '@trpc/server';
import { z } from 'zod';
import { configSchemaOf, createModuleStates, type ModuleStates } from './core/module-states.ts';
import { findMissingTools, hasToolInPath, type ToolLookup } from './core/module-tools.ts';
import type { publicModules } from './modules.ts';

/** Returns module names mounted remotely on primary whose known peer status is offline (`online === false`). */
export function createHiddenRemoteModules(states: ModuleStates, nodeHub: NodeHub): () => Promise<ReadonlySet<string>> {
  return async () => {
    const remoteNames = states
      .list()
      .filter((mod) => mod.remote)
      .map((mod) => mod.name);
    if (remoteNames.length === 0) return new Set();
    const { remoteModules } = await nodeHub.state();
    return new Set(
      remoteNames.filter((name) => {
        const entry = Object.hasOwn(remoteModules, name) ? remoteModules[name] : undefined;
        return entry !== undefined && !entry.online;
      }),
    );
  };
}

/** Returns true when a remote module or capability action would be refused by the online peer's announced policy. */
export function createRefusedRemoteAction(states: ModuleStates, nodeHub: NodeHub): ActionRefused {
  return (action) => {
    const moduleName = action.path.split('.')[0] ?? '';
    const isRemoteModule = Boolean(states.get(moduleName)?.remote);
    const capability =
      !isRemoteModule && action.runsOn?.startsWith('capability:')
        ? action.runsOn.slice('capability:'.length)
        : undefined;
    if (!isRemoteModule && !capability) return false;
    const policy = nodeHub.peerPolicyFor(moduleName, capability);
    return policy !== undefined && isDeniedByRemotePolicy(policy, action);
  };
}

export function createAppRouter<const T extends readonly ModuleDefinition[]>(
  modules: T,
  deps: ModuleDeps,
  config: Record<string, unknown>,
  onClose: (close: NonNullable<ModuleInstance['close']>) => void,
  extra: Record<string, ModuleInstance['router']> = {},
  {
    onRoutes,
    states = createModuleStates(),
    off = [],
    role = 'standalone',
    configPath,
    dbPath = ':memory:',
    jobs = createJobRunner(deps.db, streamSpawn, 2),
    confirmations = createConfirmations(),
    backup = createBackup({ dbPath }),
    replicaSecondary,
    catalog,
    gate = llmGate,
    voiceDeps = voiceRuntime,
    voiceContext,
    nodeHub,
    scheduler,
    assistantFetch = deps.fetch,
    remoteAssistant,
    remoteSearch,
    remoteBar,
    autoBackup = false,
    hasAutoBackup = () => autoBackup,
    briefDelivery = true,
    inbox,
    onInbox,
    push,
    specialists,
    searchIndex,
    serverPrivacyPath,
    onCoreSaved,
    pill = createPill({ role, send: () => false }),
    hasTool = hasToolInPath,
  }: {
    onRoutes?: (name: string, instance: Pick<ModuleInstance, 'routes' | 'keyRoutes'>) => void;
    states?: ModuleStates;
    off?: readonly string[];
    role?: NodeRole;
    configPath?: string;
    dbPath?: string;
    jobs?: ReturnType<typeof createJobRunner>;
    confirmations?: ReturnType<typeof createConfirmations>;
    backup?: Backup;
    replicaSecondary?: ReplicaSecondary;
    catalog?: CatalogService;
    gate?: typeof llmGate;
    voiceDeps?: VoiceDeps;
    voiceContext?: Context;
    nodeHub?: NodeHub;
    scheduler?: Scheduler;
    assistantFetch?: typeof fetch;
    remoteAssistant?: RemoteAssistant;
    remoteSearch?: RemoteSearch;
    remoteBar?: RemoteBar;
    autoBackup?: boolean;
    hasAutoBackup?: () => boolean;
    briefDelivery?: boolean;
    inbox?: Inbox;
    onInbox?: (inbox: Inbox) => void;
    push?: PushService;
    specialists?: Map<string, RegisteredSpecialist>;
    searchIndex?: SearchIndex;
    serverPrivacyPath?: string;
    onCoreSaved?: (config: Config) => void;
    pill?: ReturnType<typeof createPill>;
    hasTool?: ToolLookup;
  } = {},
) {
  type Entries = { [M in T[number] as M['name']]: ReturnType<M['create']>['router'] };
  const parsedCore = coreConfigSchema.parse(config);
  let liveAssistant = parsedCore.assistant;
  if (gate === llmGate) gate.setConcurrency(parsedCore.assistant.parallel);
  const effectiveNodeHub = nodeHub ?? createNodeHub({ db: deps.db, role });
  const hasPeers = role === 'primary' && deps.db.select({ id: peers.id }).from(peers).limit(1).all().length > 0;
  let finalRouter: AnyRouter | undefined;
  const invokeAction =
    deps.invokeAction ??
    (voiceContext
      ? (action: string, input?: unknown) => {
          if (!finalRouter) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Router not ready' });
          return invokeScheduledAction(finalRouter, voiceContext, action, states, input);
        }
      : undefined);
  const effectivePush =
    push ??
    createPush({
      db: deps.db,
      role,
      subject: resolveVapidSubject(parsedCore.server.allowedOrigins),
      fetch: deps.fetch,
      log: deps.log,
    });
  const effectiveInbox =
    inbox ??
    createInbox({
      db: deps.db,
      onInsert: (item) => effectivePush.notify({ title: item.title, url: item.link ?? '/chat' }),
    });
  onInbox?.(effectiveInbox);
  const effectiveSpecialists = specialists ?? new Map<string, RegisteredSpecialist>();
  const effectiveSearchIndex = searchIndex ?? createSearchIndex({ dbPath, coreDb: deps.db, log: deps.log });
  if (!searchIndex) onClose(() => effectiveSearchIndex.close());
  const readLlmConfig = () => {
    const raw = config.assistant;
    if (raw && typeof raw === 'object') {
      const parsed = coreConfigSchema.shape.assistant.safeParse(raw);
      if (parsed.success) return parsed.data;
    }
    return liveAssistant;
  };
  // Read from the live config: a choice saved in Impostazioni counts from the next model call.
  const closedToAssistant = (target: string) =>
    isClosedToAssistant({ privacy: coreConfigSchema.shape.privacy.parse(config.privacy) }, target);
  const moduleBaseDeps = {
    ...deps,
    isClosedToAssistant: closedToAssistant,
    briefHours: parsedCore.brief,
    briefDelivery,
    llmConfig: readLlmConfig,
    llmGate: gate,
    nodeRole: role,
  };
  const entries = modules.map((definition) => {
    const info = {
      name: definition.name,
      kind: 'public',
      schema: configSchemaOf(definition.settingsSchema ?? definition.config),
      configPath: definition.name === 'ia' ? ['assistant'] : [definition.name],
      setupNote: definition.setupNote,
      benefit: definition.benefit,
      provides: definition.provides,
      requires: definition.requires,
      optional: definition.optional,
      personalData: definition.personalData,
    } as const;
    // A module that is off is not created: no router, no timers. tRPC answers NOT_FOUND for its paths, and
    // `settings.modules` (the states) is how clients learn it is off.
    if (off.includes(definition.name)) {
      states.set({ ...info, status: 'off' });
      return [definition.name, router({})];
    }
    if (!runsOnNode(definition.runsOn, role)) {
      if (role === 'secondary') {
        if (definition.runsOn === 'primary') {
          states.set({ ...info, status: 'off', reason: 'primary-node' });
          return [definition.name, router({})];
        }
        const ownDb = definition.migrations
          ? openDatabase(moduleDbPath(dbPath, definition.name), definition.migrations)
          : undefined;
        const instance = definition.create({
          ...inertSecondaryDeps(deps),
          // Guards like the Calendario's Brief and secretary read nodeRole to stay off on a replica.
          nodeRole: role,
          ...(invokeAction ? { invokeAction } : {}),
          wakeTargets: parsedCore.server.wakeTargets,
          ...(ownDb && { db: ownDb }),
          config: config[definition.name],
        });
        const trimmed = trimCapabilityRouter(instance.router);
        states.set({ ...info, status: 'off', reason: 'primary-node' });
        if (!trimmed) {
          void instance.close?.();
          ownDb?.$client.close();
          return [definition.name, router({})];
        }
        if (ownDb) {
          backup.add(definition.name, ownDb.$client);
          onClose(() => ownDb.$client.close());
        }
        if (instance.close) onClose(instance.close);
        return [definition.name, trimmed];
      }
      if (role === 'primary' && hasPeers && definition.runsOn?.startsWith('capability:')) {
        const proxyRouter = createProxyRouter(definition, {
          deps,
          configSlice: config[definition.name],
          wakeTargets: parsedCore.server.wakeTargets,
          nodeHub: effectiveNodeHub,
        });
        states.set({ ...info, status: 'on', remote: true, schema: undefined });
        return [definition.name, proxyRouter];
      }
      states.set({ ...info, status: 'off', reason: 'other-node' });
      return [definition.name, router({})];
    }
    // A public module that fails to open its database or to start stops the server, as before: it is shipped code.
    const ownDb = definition.migrations
      ? openDatabase(moduleDbPath(dbPath, definition.name), definition.migrations)
      : undefined;
    if (ownDb) {
      backup.add(definition.name, ownDb.$client);
      onClose(() => ownDb.$client.close());
    }
    const createdModuleDeps = {
      ...moduleBaseDeps,
      ...(definition.name === 'ia' ? { fetch: assistantFetch } : {}),
      ...(invokeAction ? { invokeAction } : {}),
      inbox: scopeInboxWriter(effectiveInbox.writer, definition.name),
      wakeTargets: parsedCore.server.wakeTargets,
      ...(ownDb && { db: ownDb }),
      config: config[definition.name],
    };
    const instance = definition.create(createdModuleDeps);
    if (definition.specialist) {
      const specContext = definition.specialist.context;
      effectiveSpecialists.set(definition.name, {
        name: definition.name,
        description: definition.specialist.description,
        prompt: definition.specialist.prompt,
        label: definition.specialist.label,
        chat: definition.specialist.chat,
        ...(definition.specialist.maxContextChars !== undefined
          ? { maxContextChars: definition.specialist.maxContextChars }
          : {}),
        ...(definition.specialist.handoff !== undefined ? { handoff: definition.specialist.handoff } : {}),
        ...(specContext ? { context: () => specContext(createdModuleDeps) } : {}),
      });
    }
    if (instance.close) onClose(instance.close);
    onRoutes?.(definition.name, instance);
    if (instance.search) effectiveSearchIndex.register(definition.name, instance.search);
    const missingTools = findMissingTools(definition.tools, hasTool);
    for (const tool of missingTools) {
      deps.log.warn({ module: definition.name, tool }, 'Module missing system program');
    }
    states.set({ ...info, status: 'on', ...(missingTools.length > 0 ? { missingTools } : {}) });
    const modRouter =
      role === 'primary' ? wrapCapabilityActions(definition.name, instance.router, effectiveNodeHub) : instance.router;
    return [definition.name, modRouter];
  });
  const wrappedExtra =
    role === 'primary'
      ? Object.fromEntries(
          Object.entries(extra).map(([name, modRouter]) => [
            name,
            wrapCapabilityActions(name, modRouter, effectiveNodeHub),
          ]),
        )
      : extra;
  // fromEntries erases the literal name/router association; extra routers remain runtime-only.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- tRPC consumes the mapped record proven by each factory.
  const app = router({ ...Object.fromEntries(entries), ...wrappedExtra, jobs: createJobsRouter(jobs) } as Entries & {
    jobs: ReturnType<typeof createJobsRouter>;
  });
  const settings = createSettingsRouter({
    states,
    configPath,
    serverPrivacyPath,
    onCoreSaved: (saved) => {
      liveAssistant = saved.assistant;
      config.assistant = saved.assistant;
      config.mcp = saved.mcp;
      config.privacy = saved.privacy;
      if (gate === llmGate) gate.setConcurrency(saved.assistant.parallel);
      onCoreSaved?.(saved);
    },
  });
  const backupRouter = createBackupRouter(backup, replicaSecondary);
  const confirmationRouter = createConfirmationsRouter(confirmations);
  const effectiveCatalog =
    catalog ??
    createCatalogService({
      db: deps.db,
      run: deps.run,
      jobs,
      reposDir: reposRoot,
      installedDir: installedRoot,
      localDir: privateRoot,
      reservedNames: new Set([...modules.map((m) => m.name), ...RESERVED_CORE_NAMES]),
    });
  if (!catalog) onClose(() => effectiveCatalog.close());
  const llm = deps.capabilities.get('llm') ?? null;
  const inboxRouter = createInboxRouter(effectiveInbox, () => finalRouter);
  const searchRouter = createSearchRouter(effectiveSearchIndex, remoteSearch);
  const registered = router({
    ...app._def.record,
    inbox: inboxRouter,
    search: searchRouter,
    settings,
    agents: agentsRouter,
    confirmations: confirmationRouter,
    backup: backupRouter,
  });
  const extractionAdapter = createExtractionAdapter(deps.capabilities);
  const assistantConfig = parsedCore.assistant;
  const extractionService = createExtraction(
    () => registered,
    confirmations,
    extractionAdapter,
    { numCtx: Math.min(assistantConfig.numCtx, 8192) },
    deps.log,
    llm,
    closedToAssistant,
  );
  if (assistantConfig.enabled) {
    const mail = deps.capabilities.get('mail');
    if (mail) {
      onClose(
        startAutoMailExtraction(
          mail,
          (previewCtx, selection, mode) =>
            closedToAssistant('mail') ? Promise.resolve(null) : extractionService.preview(previewCtx, selection, mode),
          deps.db,
          deps.log,
        ),
      );
    }
  }
  const history = createAssistantHistory(deps.db, deps.log);
  const hiddenRemote = createHiddenRemoteModules(states, effectiveNodeHub);
  const refusedRemote = createRefusedRemoteAction(states, effectiveNodeHub);
  const effectiveScheduler =
    scheduler ??
    createScheduler({
      db: deps.db,
      log: deps.log,
      invoke: (action) =>
        voiceContext
          ? invokeScheduledAction(registered, { ...voiceContext, scheduled: true }, action, states)
          : Promise.reject(new Error('Scheduler invoke unavailable')),
    });
  if (!scheduler) onClose(() => effectiveScheduler.close());
  const schedulesRouter = createSchedulesRouter({
    scheduler: effectiveScheduler,
    hasAutoBackup,
    backupState: () => backup.state(),
    labelOf: (path) => listActions(registered).find((action) => action.path === path)?.label,
    listSchedulable: async () => {
      const hidden = await hiddenRemote();
      return listActions(registered, hidden)
        .filter((action) => action.schedulable)
        .map(({ path, label }) => ({ path, label }));
    },
  });
  if (voiceContext) {
    confirmations.attachHydrator((row) => {
      const action = listActions(registered).find((item) => item.path === row.action && !item.pageOnly);
      if (!action) return null;
      return {
        validate: async (edited) => {
          await validateActionInput(registered, action.path, z.record(z.string(), z.unknown()).parse(edited));
        },
        run: async (edited) => {
          const chosen = edited ?? row.input;
          return callTRPCProcedure({
            router: registered,
            path: action.path,
            type: action.kind,
            ctx: { ...voiceContext, client: { kind: 'loopback' }, agentRequest: true },
            getRawInput: async () => chosen,
            signal: undefined,
            batchIndex: 0,
          });
        },
      };
    });
    confirmations.loadPersisted();
  }
  const assistant = createAssistantRouter(
    () => registered,
    confirmations,
    deps.log,
    history,
    hiddenRemote,
    undefined,
    effectiveSpecialists,
    llm,
    buildCoreContextLines,
    (name) => states.get(name)?.personalData,
    refusedRemote,
  );
  effectiveInbox.setSpecialists(
    [...effectiveSpecialists.values()].map(({ name, description, label, chat }) => ({
      name,
      description,
      label,
      chat,
    })),
  );
  const voice = createVoice(
    parsedCore,
    voiceDeps,
    history,
    remoteAssistant ? () => remoteAssistant.isConnected() : undefined,
  );
  onClose(() => voice.close());
  if (role === 'primary') {
    effectiveNodeHub.setSearch(async (query) => {
      const result = await effectiveSearchIndex.search({ query, limit: BAR_SEARCH_MAX_ROWS, newest: false });
      return filterSearchBarRows(result.rows);
    });
  }
  if (role === 'primary' && voiceContext) {
    effectiveNodeHub.setBar((path, input, signal) =>
      runBarAction({ getRouter: () => finalRouter, path, input, ctx: voiceContext, signal }),
    );
    effectiveNodeHub.setAssistantAsk(async (text, signal) => {
      if (!parsedCore.assistant.enabled) throw new TRPCError({ code: 'PRECONDITION_FAILED' });
      const conversationId = history.currentConversationId();
      const turn = history.begin('voice', text, conversationId);
      try {
        return await assistant
          .createCaller({ ...voiceContext, assistantTurn: turn }, { signal })
          .ask({ text, conversationId });
      } finally {
        turn.finish();
      }
    });
  }
  if (voiceContext)
    voice.listen((text, signal, assistantTurn, conversationId) =>
      !assistantTurn && remoteAssistant?.isConnected()
        ? remoteAssistant.ask(text, signal)
        : assistant
            .createCaller({ ...voiceContext, assistantTurn }, { signal })
            .ask({ text, ...(conversationId ? { conversationId } : {}) }),
    );
  // On the primary the PC's microphone and module installs reach the paired desk through the node link.
  const forwardOnPrimary = <R extends AnyRouter>(
    local: R,
    prefix: string,
    timeoutMs: number,
    only?: (type: string, relPath: string) => boolean,
    localReads?: boolean,
  ): R => (role === 'primary' ? forwardToPc(local, effectiveNodeHub, { prefix, timeoutMs, only, localReads }) : local);
  const appRouter = router({
    ...app._def.record,
    assistant,
    inbox: inboxRouter,
    search: searchRouter,
    push: createPushRouter(effectivePush),
    voice: forwardOnPrimary(
      createVoiceRouter(voice, assistant, remoteAssistant, { nodeHub: effectiveNodeHub, role }),
      'voice',
      15_000,
      (_type, relPath) => relPath !== 'transcribeClip',
    ),
    registry: createRegistryRouter(() => registered, hiddenRemote),
    settings,
    agents: agentsRouter,
    confirmations: confirmationRouter,
    backup: backupRouter,
    modules: createEnabledRouter(states),
    // Mounted only outside `registered` so MCP agents, `registry.list`, palette, and assistant never see or call it.
    catalog: forwardOnPrimary(createCatalogRouter(effectiveCatalog), 'catalog', 180_000, undefined, true),
    extraction: createExtractionRouter(extractionService, deps.capabilities, extractionAdapter),
    nodes: createNodesRouter(effectiveNodeHub),
    schedules: schedulesRouter,
    pill: createPillRouter(pill),
    bar: createBarRouter(() => finalRouter, remoteBar),
    changes: createChangesRouter(() => finalRouter),
  });
  finalRouter = appRouter;
  if (role === 'primary' && invokeAction) {
    effectiveNodeHub.setReportTarget({ router: appRouter, invokeAction });
  }
  return appRouter;
}

export type AppRouter = ReturnType<typeof createAppRouter<typeof publicModules>>;
