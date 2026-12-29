import { createLlmGate, llmGate } from './core/llm-gate.ts';
import { createLocalEngineMemoryGuard, type LocalEngineMemoryReader } from './core/local-engine-memory.ts';
import { localUrl } from './core/llm-http.ts';
import {
  runsOnNode,
  noopInbox,
  type ModuleDefinition,
  type ModuleInstance,
  type ModuleRunsOn,
  type RegisteredSpecialist,
} from './core/module.ts';
import { createSearchIndex } from './core/search.ts';
import { createCapabilityRegistry, type CapabilityRegistry } from './core/capabilities.ts';
import { createDesktopNotify } from './core/desktop-notify.ts';
import { createPill } from './core/pill.ts';
import { createFocusHistory } from './core/focus-history.ts';
import { peerOffline } from './core/errors.ts';
import { createFiles } from './core/files.ts';
import { registerMcp } from './core/mcp.ts';
import { createConfirmations } from './core/confirmations.ts';
import { createProposalStore } from './core/proposal-store.ts';
import { registerFiles } from './core/file-routes.ts';
import type { IncomingMessage } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TRPCError, type AnyRouter } from '@trpc/server';
import { extname, join, relative } from 'node:path';
import { z } from 'zod';
import type { Context } from './core/trpc.ts';
import { createInbox, type Inbox } from './core/inbox.ts';
import { createPush, resolveVapidSubject, type PushService } from './core/push.ts';
import { createScheduler, invokeScheduledAction } from './core/scheduler.ts';
import { eq } from 'drizzle-orm';
import fastifyHelmet from '@fastify/helmet';
import fastifyCompress from '@fastify/compress';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import {
  fastifyTRPCPlugin,
  type CreateFastifyContextOptions,
  type FastifyTRPCPluginOptions,
} from '@trpc/server/adapters/fastify';
import {
  createDeviceSockets,
  createNodeSockets,
  extractToken,
  isHostTokenPeer,
  isLoopbackPeer,
  isSocket,
  resolveClient,
  resolveGuest,
  resolveNode,
  type IsLoopback,
} from './core/auth.ts';
import { emptyConfig, type Config } from './core/config.ts';
import { pomodoroChimePath } from './modules/pomodoro/live.ts';
import { openDb, type Db } from './db/index.ts';
import { peers } from './db/schema.ts';
import { run as realRun, streamSpawn, type Run, type StreamSpawn } from './core/exec.ts';
import { createJobRunner } from './core/jobs.ts';
import { publicModules } from './modules.ts';
import { discoverModules, hubRoot, installedRoot, privateRoot, reposRoot } from './core/discovery.ts';
import { createCatalogService } from './core/catalog.ts';
import { allowedOrigins, isAllowedHost, isAllowedOrigin } from './core/origin.ts';
import { createModuleStates } from './core/module-states.ts';
import type { ToolLookup } from './core/module-tools.ts';
import { createBackup, startDailyCheck } from './core/backup.ts';
import { EXPIRY_NOTICE_MS, warnExpiringDevices } from './core/device-expiry.ts';
import { startServerWatch } from './core/server-watch.ts';
import { readBatteryStatus } from './modules/health/battery.ts';
import { readFreeDiskBytes } from './modules/health/module.ts';
import { DEFAULT_MAX_ARCHIVE_BYTES } from './core/replica-archive.ts';
import {
  clearFallbackNotice,
  primaryReplicasDirPath,
  resolveBackupRoot,
  type FallbackNotice,
  type FallbackRuntime,
} from './core/replica-boot.ts';
import { coreMergeRules, type MergeRule } from './core/replica-merge.ts';
import { linkRefused, nodeTokenExpiring, tokenRefusedInFallback } from './core/node-copy.ts';
import { privacyOf, serverPrivacyPath, writeServerPrivacy } from './core/server-privacy.ts';
import {
  createFallbackEnterWatcher,
  createFallbackReturnWatcher,
  primaryIsUp,
  announceServerOff,
  closeServerOff,
} from './core/replica-fallback.ts';
import { createReplicaPrimary } from './core/replica-primary.ts';
import { registerReplicaBackupRoutes } from './core/replica-routes.ts';
import { createReplicaSecondary, startReplicaSchedule } from './core/replica-secondary.ts';
import { RESTART_EXIT_CODE } from './core/settings-router.ts';
import { recordOffsite } from './core/offsite.ts';
import { readBuildId } from './core/build-id.ts';
import { createNodeHub, resolveCaelestiaSchemePath, type NodeHub } from './core/node-hub.ts';
import { createRemoteLlmFetch, probeLocalLlm } from './core/llm-remote.ts';
import { createNodeLink, type NodeLink } from './core/node-link.ts';
import type { RemoteAssistant } from './core/voice-router.ts';
import type { RemoteSearch } from './core/search-router.ts';
import type { RemoteBar } from './core/bar-router.ts';
import { listActionCapabilities } from './core/remote-policy.ts';
import { resolveNodeTokenPath } from './core/node-token-file.ts';
import { createAppRouter, createHiddenRemoteModules, createRefusedRemoteAction, type AppRouter } from './router.ts';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const pkgVersionSchema = z.object({ version: z.string() });
const defaultHubVersion = pkgVersionSchema.parse(
  JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')),
).version;

// Answers only, and only where it is registered: unpacking request bodies would let a small one fill the memory, and
// uploads, backups and the assistant keep their own bytes.
const COMPRESS = { globalDecompression: false };
const stripQuery = (url: string | undefined) => (url ?? '').split('?')[0] ?? '';
/** The node token travels only in `Authorization: Bearer`, never in the query string. */
const bearerToken = (authorization: string | undefined) => /^Bearer (.+)$/.exec(authorization ?? '')?.[1] ?? null;

/** Fastify request log serializer that removes query strings so input payloads never reach journal logs. */
export function serializeRequest(req: {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  host?: string;
  hostname?: string;
  ip?: string;
  remoteAddress?: string;
  remotePort?: number;
  socket?: { remotePort?: number };
}) {
  const acceptVersion = req.headers?.['accept-version'];
  return {
    method: req.method ?? '',
    url: stripQuery(req.url),
    version: typeof acceptVersion === 'string' ? acceptVersion : undefined,
    host: req.host ?? req.hostname,
    remoteAddress: req.ip ?? req.remoteAddress,
    remotePort: req.socket?.remotePort ?? req.remotePort,
  };
}

// `run` and `config` default to the real system and an empty config so tests never touch the desktop or personal files.
// `isLoopback` decides which peer is "the PC"; only `fake.ts` and tests replace it, `index.ts` never does.
export function buildServer({
  dbPath,
  deps = {},
  config = emptyConfig,
  isLoopback = isLoopbackPeer,
  hostToken,
  webRoot,
  moduleRoots = [],
  exampleModules = process.env.HUB_EXAMPLE_MODULES === '1',
  onlyModules,
  settings,
  catalog,
  autoBackup = false,
  fallback,
  fallbackNotice,
}: {
  dbPath: string;
  deps?: {
    voice?: import('./core/voice.ts').VoiceDeps;
    run?: Run;
    hasTool?: ToolLookup;
    llmGate?: ReturnType<typeof createLlmGate>;
    fetch?: typeof fetch;
    readLocalEngineMemory?: LocalEngineMemoryReader;
    probeLocalLlm?: () => Promise<boolean>;
    spawn?: StreamSpawn;
    onJobs?: (jobs: ReturnType<typeof createJobRunner>) => void;
    onInbox?: (inbox: Inbox) => void;
    onSpecialists?: (specialists: Map<string, RegisteredSpecialist>) => void;
    onPush?: (push: PushService) => void;
    onConfirmations?: (confirmations: ReturnType<typeof createConfirmations>) => void;
    schedulerNow?: () => number;
    hasAutoBackup?: () => boolean;
    /** False in the e2e fake: the Brief neither runs its timers nor writes Inbox rows, so unread badges stay put. */
    briefDelivery?: boolean;
    onScheduler?: (ctx: { scheduler: ReturnType<typeof createScheduler>; db: Db }) => void;
    testRouters?: Record<string, AnyRouter>;
    testModules?: readonly ModuleDefinition[];
    configureCapabilities?: (capabilities: CapabilityRegistry) => void;
    sendUdp?: import('./core/module.ts').SendUdp;
    buildId?: string;
    hubVersion?: string;
    exit?: (code: number) => void;
    onNodeHub?: (hub: NodeHub) => void;
    fallbackReturnMs?: number;
    maxRestoreBytes?: number;
    replicaNow?: () => Date;
  };
  config?: Config;
  isLoopback?: IsLoopback;
  /** Per-boot host secret checked only against real loopback TCP peers; `index.ts` generates and writes it. */
  hostToken?: string;
  /** The built web app (`apps/web/dist`). Without it the server answers the API only. */
  webRoot?: string;
  moduleRoots?: readonly string[];
  exampleModules?: boolean;
  /** Folder names of the module roots to load; unset loads all. For tests, like `isLoopback`: `index.ts` never sets it. */
  onlyModules?: readonly string[];
  /**
   * Without it Impostazioni can read module states but not the config file. `onRestart` runs once the response to a
   * save is sent: `index.ts` exits with a code the service manager restarts on, the e2e fake restarts in place. Left
   * out, a save writes the file and answers `restarting: false` (a dev server nobody would start again).
   */
  settings?: { configPath: string; onRestart?: () => void };
  catalog?: {
    reposDir?: string;
    installedDir?: string;
    localDir?: string;
    buildCommand?: { bin: string; args: string[] };
    onRestart?: () => void;
  };
  /** Starts the daily copy check. Only `index.ts` sets it: tests and the e2e fake run a copy through `backup.run`. */
  autoBackup?: boolean;
  fallback?: FallbackRuntime;
  fallbackNotice?: FallbackNotice;
}) {
  const effectiveIsLoopback: IsLoopback = config.server.trustLoopback ? isLoopback : () => false;
  const run = deps.run ?? realRun;
  const db = openDb(dbPath);
  const gate = deps.llmGate ?? createLlmGate(config.assistant.parallel);
  if (deps.llmGate === llmGate) gate.setConcurrency(config.assistant.parallel);
  const backup = createBackup({
    dbPath,
    core: db.$client,
    enabled: config.backup.enabled,
    dir: config.backup.dir,
  });
  const jobs = createJobRunner(db, deps.spawn ?? streamSpawn, config.jobs.maxConcurrent);
  deps.onJobs?.(jobs);
  const allowlist = allowedOrigins(config);
  const rawFetch = deps.fetch ?? fetch;
  const app = fastify({
    logger: process.env.NODE_ENV === 'test' ? false : { serializers: { req: serializeRequest } },
    // A tRPC HTTP batch puts every procedure in one path parameter; the default 100 refused a page's batch with 414.
    routerOptions: { maxParamLength: 5000 },
    forceCloseConnections: true,
  });
  const localEngineGuard =
    config.server.role !== 'primary' && deps.readLocalEngineMemory
      ? createLocalEngineMemoryGuard({
          read: deps.readLocalEngineMemory,
          log: { warn: (fields, msg) => app.log.warn(fields, msg) },
        })
      : undefined;
  const baseFetch: typeof fetch = localEngineGuard
    ? async (input, init) => {
        const res = await rawFetch(input, init);
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (res.ok && url === localUrl) {
          void localEngineGuard.noteUsed();
        }
        return res;
      }
    : rawFetch;
  // Set once the node link exists (secondary only): the PC's `/desk` follows the server while the link is up.
  let primaryLinkUp: () => boolean = () => false;
  const push = createPush({
    db,
    role: config.server.role,
    subject: resolveVapidSubject(allowlist),
    fetch: baseFetch,
    log: app.log,
  });
  deps.onPush?.(push);
  app.addHook('onClose', () => push.close());
  app.register(fastifyHelmet, {
    global: true,
    hsts: false,
    crossOriginOpenerPolicy: false,
    originAgentCluster: false,
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'no-referrer' },
    noSniff: true,
    crossOriginResourcePolicy: { policy: 'same-origin' },
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        workerSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'", 'ws:', 'wss:'],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
      },
    },
  });
  app.addHook('onRequest', async (req, reply) => {
    if (!isAllowedHost(req.headers.host, allowlist))
      return reply.header('connection', 'close').code(421).send({ error: 'Host not allowed' });
    return undefined;
  });
  app.addHook('onClose', () => db.$client.close());
  app.addHook('onClose', () => jobs.close());
  const files = createFiles();
  app.addHook('onClose', () => files.close());
  app.register(async (scope) =>
    registerFiles(scope, {
      db,
      files,
      isLoopback: effectiveIsLoopback,
      hostToken,
      maxUploadMb: config.files?.maxUploadMb ?? 25,
      deviceTokenTtlDays: config.server.deviceTokenTtlDays,
      origins: allowlist,
    }),
  );
  const sockets = createDeviceSockets();
  const nodeSockets = createNodeSockets();
  const nodeHub = createNodeHub({
    db,
    role: config.server.role,
    hubVersion: deps.hubVersion ?? defaultHubVersion,
    buildId: deps.buildId ?? 'unknown',
    caelestiaPath: config.server.role === 'primary' ? resolveCaelestiaSchemePath(dbPath) : undefined,
    log: app.log,
  });
  deps.onNodeHub?.(nodeHub);
  if (fallback) {
    nodeHub.setFallback({ since: fallback.since, replicaAt: fallback.replicaAt });
  } else if (fallbackNotice) {
    nodeHub.setFallbackNotice({
      backupDate: fallbackNotice.backupDate,
      backupFolder: fallbackNotice.backupFolder,
      at: fallbackNotice.at,
    });
    nodeHub.setFallbackNoticeDismiss(() => clearFallbackNotice(dbPath));
  }
  // Registered before fastifyWebsocket so FIFO `preClose` runs nodeHub.close() before client sockets close.
  app.addHook('preClose', () => {
    nodeHub.close();
  });
  if (deps.buildId === undefined) {
    app.register(async () => {
      nodeHub.setBuildId(await readBuildId(repoRoot));
    });
  }
  const desktopNotify = createDesktopNotify({
    role: config.server.role,
    run,
    chimePath: pomodoroChimePath,
    log: app.log,
    notifyRemote: nodeHub.notifyDesktop,
  });
  const pill = createPill({ role: config.server.role, send: nodeHub.sendPill });
  if (config.server.role === 'primary') nodeHub.onCapability('desktop', pill.resend);
  let warnBeforeExpiry: (peer: NonNullable<Awaited<ReturnType<typeof resolveNode>>>) => void = () => {};
  const verifiedPeers = new WeakMap<IncomingMessage, NonNullable<Awaited<ReturnType<typeof resolveNode>>>>();
  const confirmations = createConfirmations(
    Date.now,
    ({ name }) => {
      push.notify({ title: `Conferma richiesta: ${name}`, url: '/chat' });
    },
    { store: createProposalStore(db) },
  );
  deps.onConfirmations?.(confirmations);
  /** A node's token is read only from `Authorization: Bearer`, never the query string, and never logged. */
  const resolveNodeHeader = (authorization: string | undefined) => resolveNode(db, bearerToken(authorization));
  // CORS does not cover WebSockets, so any page open in the browser could otherwise drive the desktop through
  // localhost. `verifyClient` runs inside the upgrade, before the connection is bound.
  async function verifyNodeUpgrade(
    req: IncomingMessage,
    done: (verified: boolean, code?: number, message?: string) => void,
  ) {
    let peer: Awaited<ReturnType<typeof resolveNode>>;
    try {
      peer = await resolveNodeHeader(req.headers.authorization);
    } catch (error) {
      app.log.error({ err: error, url: '/node/ws' }, 'Node WebSocket upgrade failed');
      return done(false, 500);
    }
    if (peer) {
      verifiedPeers.set(req, peer);
      return done(true);
    }
    app.log.warn({ url: '/node/ws' }, 'Node WebSocket upgrade refused: unauthorized');
    return done(false, 401, 'Unauthorized');
  }
  app.register(fastifyWebsocket, {
    options: {
      maxPayload: 1 << 20,
      // The 2-argument form is the one that can answer 403; `origin` is undefined when the header is missing.
      verifyClient: (
        { origin, req }: { origin: string | undefined; req: IncomingMessage },
        done: (verified: boolean, code?: number, message?: string) => void,
      ) => {
        if (!isAllowedHost(req.headers.host, allowlist)) {
          app.log.warn({ url: stripQuery(req.url) }, 'WebSocket upgrade refused: host not allowed');
          return done(false, 421, 'Host not allowed');
        }
        // A node upgrade is a WebSocket upgrade too: its token is only ever read from the Authorization header.
        if (stripQuery(req.url) === '/node/ws') {
          if (origin !== undefined) {
            app.log.warn({ url: '/node/ws' }, 'Node WebSocket upgrade refused: origin not allowed');
            return done(false, 403, 'Origin not allowed');
          }
          void verifyNodeUpgrade(req, done);
          return;
        }
        if (isAllowedOrigin(origin, allowlist)) return done(true);
        app.log.warn(
          { originPresent: origin !== undefined, url: stripQuery(req.url) },
          'WebSocket upgrade refused: origin not allowed',
        );
        return done(false, 403, 'Origin not allowed');
      },
    },
  });
  // Inside a register so it is added after @fastify/websocket loads; a bare app.get would serve it as plain HTTP.
  app.register(async (scope) => {
    scope.get('/node/ws', { websocket: true }, (socket, request) => {
      // verifyClient already resolved the token for this exact request; anything else never passed it.
      const verified = verifiedPeers.get(request.raw);
      if (!verified) return socket.close(4401, 'Unauthorized');
      verifiedPeers.delete(request.raw);
      nodeSockets.track(verified.peerId, socket);
      nodeHub.attach(verified, socket);
      warnBeforeExpiry(verified);
    });
  });
  // Registered after @fastify/websocket on purpose: the tRPC plugin's WebSocket route needs it.
  app.register(async (scope) => {
    const onClose = (close: () => void | Promise<void>) => {
      scope.addHook('onClose', close);
    };
    const states = createModuleStates();
    const ownerContext: Context = {
      db,
      run,
      jobs,
      config,
      files,
      sockets,
      nodeSockets,
      client: { kind: 'loopback' },
      remoteAddress: '127.0.0.1',
      restart: () => false,
    };
    let scheduledRouter: AnyRouter | undefined;
    const invokeAction = (action: string, input?: unknown, context: Context = ownerContext) => {
      if (!scheduledRouter) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Router not ready' });
      return invokeScheduledAction(scheduledRouter, context, action, states, input);
    };
    const scheduler = createScheduler({
      db,
      log: app.log,
      now: deps.schedulerNow,
      invoke: (action) => invokeAction(action, undefined, { ...ownerContext, scheduled: true }),
    });
    deps.onScheduler?.({ scheduler, db });
    const effectiveFetch =
      config.server.role === 'primary' ? createRemoteLlmFetch(nodeHub, baseFetch, app.log) : baseFetch;
    let nodeLink: NodeLink | undefined;
    const inbox = createInbox({
      db,
      now: deps.schedulerNow,
      onInsert: (item) => push.notify({ title: item.title, url: item.link ?? '/chat' }),
    });
    // Once per token: the Inbox keeps one item per key, and the item also reaches the phone as a push.
    warnBeforeExpiry = ({ peerId, nodeId, expiresAt }) => {
      if (expiresAt - Date.now() > EXPIRY_NOTICE_MS) return;
      const name = db.select({ name: peers.name }).from(peers).where(eq(peers.id, peerId)).get()?.name ?? nodeId;
      inbox.write({
        writer: 'devices',
        ...nodeTokenExpiring(name, expiresAt),
        link: '/desk/devices',
        dedupeKey: `node-token:${peerId}:${expiresAt}`,
      });
    };
    const discoveredDeps = {
      run,
      fetch: effectiveFetch,
      log: app.log,
      zones: new Set(publicModules.flatMap((m) => m.zones ?? [])),
      focusHistory: createFocusHistory(db),
      capabilities: createCapabilityRegistry(),
      trackJob: jobs.track,
      seedSchedule: scheduler.seed,
      briefHours: config.brief,
      invokeAction,
      desktopNotify: desktopNotify.notify,
      showPill: pill.show,
      ...(config.server.role === 'primary' ? { onCapability: nodeHub.onCapability } : {}),
      ...(config.server.role === 'secondary'
        ? { reportToPrimary: (action: string, input?: unknown) => nodeLink?.report(action, input) ?? false }
        : {}),
    };
    const moduleDeps = {
      ...discoveredDeps,
      db,
      inbox: noopInbox,
      ...(localEngineGuard ? { localEngineMemory: localEngineGuard } : {}),
      ...(deps.sendUdp ? { sendUdp: deps.sendUdp } : {}),
      ...(config.server.role === 'primary'
        ? {
            remoteCaelestia: { get: nodeHub.caelestia, subscribe: nodeHub.subscribeCaelestia },
          }
        : {}),
    };
    const reserved = [
      ...publicModules.map((m) => m.name),
      'registry',
      'settings',
      'modules',
      'agents',
      'confirmations',
      'backup',
      'assistant',
      'inbox',
      'push',
      'brief',
      'extraction',
      'jobs',
      'schedules',
      'catalog',
      'nodes',
      'pill',
      'search',
      'bar',
    ];
    const refuseForeignPage = async (req: FastifyRequest, reply: FastifyReply) => {
      if (req.headers.origin !== undefined && !isAllowedOrigin(req.headers.origin, allowlist))
        return reply.code(403).send({ error: 'Origin not allowed' });
      if (req.headers['sec-fetch-site'] === 'cross-site')
        return reply.code(403).send({ error: 'Cross-site request not allowed' });
      return undefined;
    };
    const registerModuleRoutes = (
      name: string,
      { routes, keyRoutes }: Pick<ModuleInstance, 'routes' | 'keyRoutes'>,
    ) => {
      if (routes)
        scope.register(
          async (moduleScope) => {
            moduleScope.addHook('onRequest', refuseForeignPage);
            moduleScope.addHook('onRequest', async (req, reply) => {
              const client = await resolveClient(
                db,
                effectiveIsLoopback,
                req,
                extractToken(req.headers.authorization, null),
                config.server.deviceTokenTtlDays,
                hostToken,
              );
              if (client.kind === 'anonymous') return reply.code(401).send({ error: 'Pair this device first' });
              return undefined;
            });
            routes(moduleScope);
          },
          { prefix: `/m/${name}` },
        );
      if (keyRoutes)
        scope.register(
          async (keyScope) => {
            keyScope.addHook('onRequest', refuseForeignPage);
            keyRoutes(keyScope);
          },
          { prefix: `/m/${name}/key` },
        );
    };
    const discoveredRunsOn = new Map<string, ModuleRunsOn>();
    const mergeRules: Record<string, Readonly<Record<string, MergeRule>>> = {
      'hub.db': coreMergeRules,
    };
    const specialists = new Map<string, RegisteredSpecialist>();
    deps.onSpecialists?.(specialists);
    const searchIndex = createSearchIndex({ dbPath, coreDb: db, log: app.log });
    onClose(() => searchIndex.close());
    const extra = await discoverModules({
      roots: moduleRoots,
      examples: exampleModules,
      onlyModules,
      reserved,
      deps: discoveredDeps,
      dbPath,
      config: config.modules ?? {},
      onClose,
      states,
      off: config.modulesOff,
      role: config.server.role,
      onDb: backup.add,
      available: publicModules
        .filter((module) => !config.modulesOff.includes(module.name) && runsOnNode(module.runsOn, config.server.role))
        .flatMap((module) => [module.name, ...(module.provides ?? [])]),
      onRoutes: registerModuleRoutes,
      onRunsOn: (name, runsOn) => discoveredRunsOn.set(name, runsOn),
      onMergeRules: (name, rules) => {
        mergeRules[`modules/${name}.db`] = rules;
      },
      inbox: inbox.writer,
      onSpecialist: (specialist) => specialists.set(specialist.name, specialist),
      onSearch: (name, source) => searchIndex.register(name, source),
      hasTool: deps.hasTool,
      ...(config.server.role === 'primary' && db.select({ id: peers.id }).from(peers).limit(1).all().length > 0
        ? { remoteNodes: nodeHub }
        : {}),
    });
    const catalogService = createCatalogService({
      db,
      run,
      jobs,
      reposDir: catalog?.reposDir ?? process.env.HUB_CATALOG_REPOS_DIR ?? reposRoot,
      installedDir: catalog?.installedDir ?? process.env.HUB_CATALOG_INSTALLED_DIR ?? installedRoot,
      localDir: catalog?.localDir ?? privateRoot,
      reservedNames: new Set(reserved),
      available: () => [
        ...states
          .list()
          .filter((module) => module.status === 'on')
          .map((module) => module.name),
        ...discoveredDeps.capabilities.list(),
      ],
      buildCommand: catalog?.buildCommand,
      onRestart: catalog?.onRestart ?? settings?.onRestart,
      // A PC joined to a server ships a module change to it: the deploy target is in this node's own config.
      ...(config.server.role === 'secondary' && config.deploy
        ? {
            deploy: {
              command: { bin: 'pnpm', args: ['--dir', hubRoot, 'server:deploy', '--apply'] },
              cleanRepos: [hubRoot, catalog?.localDir ?? privateRoot],
            },
          }
        : {}),
    });
    onClose(() => catalogService.close());
    deps.configureCapabilities?.(discoveredDeps.capabilities);
    const replicaSecondary =
      config.server.role === 'secondary' && config.server.primary && (dbPath !== ':memory:' || config.backup.dir)
        ? createReplicaSecondary({
            backupRoot: backup.folder,
            primaryUrl: config.server.primary.url,
            tokenPath: resolveNodeTokenPath(dbPath, config.server.primary.tokenFile),
            isLinkUp: () => nodeLink?.isConnected() ?? false,
            fetch: baseFetch,
            log: app.log,
            onPrivacy: (privacy) => writeServerPrivacy(serverPrivacyPath(dbPath), privacy),
          })
        : undefined;
    const remoteAssistant: RemoteAssistant | undefined =
      config.server.role === 'secondary' && config.server.primary
        ? {
            isConnected: () => nodeLink?.isConnected() ?? false,
            ask: (text, signal) => {
              if (!nodeLink) return Promise.reject(peerOffline());
              return nodeLink.askAssistant(text, signal);
            },
          }
        : undefined;
    const remoteSearch: RemoteSearch | undefined =
      config.server.role === 'secondary' && config.server.primary
        ? {
            isConnected: () => nodeLink?.isConnected() ?? false,
            search: (query, signal) => {
              if (!nodeLink) return Promise.reject(peerOffline());
              return nodeLink.searchBar(query, signal);
            },
          }
        : undefined;
    const remoteBar: RemoteBar | undefined =
      config.server.role === 'secondary' && config.server.primary
        ? {
            isConnected: () => nodeLink?.isConnected() ?? false,
            call: (path, input, signal) => {
              if (!nodeLink) return Promise.reject(peerOffline());
              return nodeLink.barCall(path, input, signal);
            },
          }
        : undefined;
    const appRouter = createAppRouter(
      [...publicModules, ...(deps.testModules ?? [])],
      moduleDeps,
      config,
      onClose,
      { ...extra, ...deps.testRouters },
      {
        onRoutes: registerModuleRoutes,
        states,
        off: config.modulesOff,
        role: config.server.role,
        dbPath,
        configPath: settings?.configPath,
        jobs,
        confirmations,
        gate,
        voiceDeps: deps.voice,
        voiceContext: ownerContext,
        backup,
        replicaSecondary,
        catalog: catalogService,
        nodeHub,
        scheduler,
        assistantFetch: effectiveFetch,
        remoteAssistant,
        remoteSearch,
        remoteBar,
        autoBackup,
        hasAutoBackup: deps.hasAutoBackup,
        briefDelivery: deps.briefDelivery,
        inbox,
        onInbox: deps.onInbox,
        push,
        specialists,
        searchIndex,
        hasTool: deps.hasTool,
        pill,
        serverPrivacyPath: fallback ? serverPrivacyPath(fallback.normalDbPath) : undefined,
        onCoreSaved: (saved) => {
          if (!deps.llmGate || deps.llmGate === llmGate) gate.setConcurrency(saved.assistant.parallel);
        },
      },
    );
    scheduledRouter = appRouter;
    // Phones and guests of the Hub the owner uses; a secondary's own pairings are not watched.
    if (config.server.role !== 'secondary') {
      const warn = () =>
        warnExpiringDevices(db, inbox, config.server.deviceTokenTtlDays, deps.schedulerNow?.() ?? Date.now());
      warn();
      const timer = setInterval(warn, 3_600_000).unref();
      onClose(() => clearInterval(timer));
    }
    // The secondary executes capabilities on demand; schedules run only on primary or standalone nodes.
    if (config.server.role !== 'secondary') scheduler.start();
    onClose(() => scheduler.close());
    if (autoBackup) onClose(startDailyCheck(backup).stop);
    // Only the real server speaks about itself: a test database is in memory.
    if (autoBackup && config.server.role === 'primary' && dbPath !== ':memory:') {
      const watch = startServerWatch({
        inbox,
        readBattery: () => readBatteryStatus(run),
        readFreeDisk: readFreeDiskBytes,
        backup,
        uptime: () => process.uptime(),
        log: app.log,
      });
      onClose(watch.stop);
    }
    if (fallback) announceServerOff(inbox, fallback, deps.replicaNow?.() ?? new Date());
    if (config.server.role === 'primary') {
      closeServerOff(inbox);
      const maxRestoreBytes = deps.maxRestoreBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
      const replicaPrimary = createReplicaPrimary({
        dbPath,
        sources: () => backup.sources(),
        now: deps.replicaNow,
        log: app.log,
        maxRestoreBytes,
      });
      onClose(() => replicaPrimary.close());
      registerReplicaBackupRoutes({
        scope,
        app,
        replicaPrimary,
        privacy: () => privacyOf(config),
        onOffsite: (at) => recordOffsite(backup.folder, at),
        maxRestoreBytes,
        resolveNodeHeader,
        stripQuery,
        deps,
      });
    }
    if (fallback) {
      const returnWatcher = createFallbackReturnWatcher({
        fallback,
        backupRoot: resolveBackupRoot(fallback.normalDbPath, config.backup.dir),
        replicaDir: join(primaryReplicasDirPath(fallback.normalDbPath, config.backup.dir), fallback.replicaFolder),
        rules: mergeRules,
        sources: () => backup.sources(),
        intervalMs: deps.fallbackReturnMs,
        maxArchiveBytes: deps.maxRestoreBytes ?? DEFAULT_MAX_ARCHIVE_BYTES,
        fetchFn: baseFetch,
        now: deps.replicaNow,
        log: app.log,
        onRefused: () => void desktopNotify.sendLocal({ ...tokenRefusedInFallback, sound: false }),
        onExit: () => deps.exit?.(RESTART_EXIT_CODE),
      });
      returnWatcher.start();
      onClose(() => returnWatcher.close());
    }
    // Last hook of the scope, so it runs first: a copy in progress finishes before any module or core handle closes.
    onClose(() => backup.close());
    if (replicaSecondary) onClose(() => replicaSecondary.close());
    if (config.server.role === 'secondary' && config.server.primary) {
      const primaryUrl = config.server.primary.url;
      let replicaSchedule: ReturnType<typeof startReplicaSchedule> | undefined;
      const enterWatcher = replicaSecondary
        ? createFallbackEnterWatcher({
            dbPath,
            afterMs: config.server.fallbackAfterMs,
            latestReplica: () => replicaSecondary.latestReplica(),
            primaryAnswers: () => primaryIsUp(primaryUrl, baseFetch),
            onRefused: () => void desktopNotify.sendLocal({ ...linkRefused, sound: false }),
            onEnter: () => deps.exit?.(RESTART_EXIT_CODE),
            now: deps.replicaNow,
            log: app.log,
          })
        : undefined;
      if (enterWatcher) onClose(() => enterWatcher.close());
      const buildId = deps.buildId ?? (await readBuildId(repoRoot));
      const secondaryModules = [
        ...publicModules,
        ...(deps.testModules ?? []),
        ...[...discoveredRunsOn].map(([name, runsOn]) => ({ name, runsOn })),
      ];
      const capabilityModules = secondaryModules
        .filter((mod) => mod.runsOn?.startsWith('capability:'))
        .map((mod) => mod.name);
      const isAdvertisedModule = (modName: string) => {
        const st = states.get(modName);
        return st?.status === 'on' || st?.reason === 'primary-node';
      };
      const capabilities = [
        ...new Set([
          ...secondaryModules.flatMap((mod) =>
            mod.runsOn?.startsWith('capability:') && states.get(mod.name)?.status === 'on'
              ? [mod.runsOn.slice('capability:'.length)]
              : [],
          ),
          ...listActionCapabilities(appRouter, isAdvertisedModule),
        ]),
      ];
      const createdNodeLink = createNodeLink({
        nodeId: config.server.nodeId,
        primaryUrl: config.server.primary.url,
        tokenPath: resolveNodeTokenPath(dbPath, config.server.primary.tokenFile),
        reconnectMs: config.server.primary.reconnectMs,
        hubVersion: deps.hubVersion ?? defaultHubVersion,
        buildId,
        capabilities,
        modules: states.list().map(({ name, status, reason }) => ({
          name,
          status:
            status === 'off' &&
            reason === 'primary-node' &&
            listActionCapabilities(appRouter, (target) => target === name).length > 0
              ? 'primary-node'
              : status,
        })),
        allowedModules: capabilityModules,
        remotePolicy: config.server.remotePolicy,
        router: appRouter,
        baseContext: {
          db,
          run,
          jobs,
          config,
          files,
          sockets,
          nodeSockets,
          restart: () => false,
        },
        onNotify: desktopNotify.sendLocal,
        onPill: pill.receive,
        onStatusChange: (connected) => {
          if (!connected) pill.show(null);
          enterWatcher?.notifyConnected(connected);
          replicaSchedule?.notifyConnected(connected);
        },
        llmFetch: baseFetch,
        llmGate: gate,
        probeLocalLlm: deps.probeLocalLlm ?? (() => probeLocalLlm(baseFetch)),
        log: app.log,
      });
      nodeLink = createdNodeLink;
      primaryLinkUp = () => createdNodeLink.isConnected();
      onClose(() => createdNodeLink.stop());
      const started = await createdNodeLink.start();
      if (started) {
        enterWatcher?.notifyConnected(createdNodeLink.isConnected());
      }
      if (replicaSecondary && autoBackup) {
        const schedule = startReplicaSchedule(replicaSecondary);
        replicaSchedule = schedule;
        onClose(() => schedule.stop());
        schedule.notifyConnected(createdNodeLink.isConnected());
      }
    }
    if (config.mcp.enabled)
      registerMcp(
        scope,
        allowlist,
        effectiveIsLoopback,
        db,
        appRouter,
        confirmations,
        {
          db,
          run,
          jobs,
          config,
          files,
          sockets,
          nodeSockets,
          restart: () => {
            if (!settings?.onRestart) return false;
            setTimeout(settings.onRestart, 200);
            return true;
          },
        },
        createHiddenRemoteModules(states, nodeHub),
        hostToken,
        createRefusedRemoteAction(states, nodeHub),
      );
    scope.register(
      async (trpcScope) => {
        // Awaited: it only reaches the routes added after it has loaded.
        await trpcScope.register(fastifyCompress, COMPRESS);
        trpcScope.addHook('onRequest', async (req, reply) => {
          const { origin } = req.headers;
          if (origin !== undefined && !isAllowedOrigin(origin, allowlist))
            return reply.header('connection', 'close').code(403).send({ error: 'Origin not allowed' });
          if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
            const contentType = req.headers['content-type'];
            const mediaType = typeof contentType === 'string' ? contentType.split(';')[0]?.trim().toLowerCase() : '';
            if (mediaType !== 'application/json')
              return reply.code(415).send({ error: 'Content-Type must be application/json' });
          }
          return undefined;
        });
        fastifyTRPCPlugin(
          trpcScope,
          {
            useWSS: true,
            trpcOptions: {
              router: appRouter,
              createContext: async ({ req, res, info }: CreateFastifyContextOptions) => {
                const token = extractToken(req.headers.authorization, info.connectionParams);
                const known = await resolveClient(
                  db,
                  effectiveIsLoopback,
                  req,
                  token,
                  config.server.deviceTokenTtlDays,
                  hostToken,
                );
                const client =
                  known.kind === 'anonymous'
                    ? ((await resolveGuest(db, req, token, config.server.deviceTokenTtlDays)) ?? known)
                    : known;
                // For a WebSocket `res` is the socket, whatever the typings say.
                if ((client.kind === 'device' || client.kind === 'guest') && isSocket(res))
                  sockets.track(client.deviceId, res, client.expiresAt);
                return {
                  db,
                  run,
                  jobs,
                  config,
                  files,
                  client,
                  viaHostToken: isHostTokenPeer(req, token, hostToken),
                  remoteAddress: req.socket.remoteAddress ?? '',
                  page: req.headers['x-hub-page']?.toString(),
                  sockets,
                  nodeSockets,
                  restart: () => {
                    const exit = settings?.onRestart;
                    if (!exit) return false;
                    // A WebSocket reply is the socket itself and has no `finish`; HTTP is the one real path.
                    if (isSocket(res)) setTimeout(exit, 200);
                    else res.raw.once('finish', exit);
                    return true;
                  },
                };
              },
              onError: ({ error, path }) => {
                if (error.code === 'INTERNAL_SERVER_ERROR')
                  app.log.error({ path, err: error.cause ?? error }, 'tRPC internal error');
              },
              keepAlive: { enabled: true, pingMs: 30_000, pongWaitMs: 5_000 },
            } satisfies FastifyTRPCPluginOptions<AppRouter>['trpcOptions'],
          },
          (err) => {
            if (err) throw err;
            // Defense in depth: onRequest rejects non-JSON first, and this scope accepts no multipart bodies.
            trpcScope.removeContentTypeParser('multipart/form-data');
          },
        );
      },
      { prefix: '/trpc' },
    );
  });
  if (webRoot) {
    app.register(async (webScope) => {
      webScope.register(fastifyCompress, COMPRESS);
      webScope.register(fastifyStatic, {
        root: webRoot,
        setHeaders(reply, path) {
          // Vite emits eight-character content hashes; HTML and configuration always revalidate.
          const hashed = /^assets\/[^/]+-[\w-]{8}\.(?:js|css|woff2?|png|jpe?g|svg|webp|avif|gif|ico|wav|mp3)$/.test(
            relative(webRoot, path).replaceAll('\\', '/'),
          );
          reply.header('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
        },
      });
      // /deck, /desk and /chat are client-side routes with no file behind them; a missing file with an extension stays a 404.
      const servePage = (req: FastifyRequest, reply: FastifyReply) => {
        const path = req.url.split('?')[0] ?? '';
        if (
          req.method !== 'GET' ||
          path.startsWith('/trpc') ||
          path.startsWith('/files') ||
          path === '/m' ||
          path.startsWith('/m/') ||
          path === '/node' ||
          path.startsWith('/node/') ||
          path === '/mcp' ||
          path.startsWith('/mcp/') ||
          extname(path)
        ) {
          return reply.code(404).send({ error: 'Not found' });
        }
        // A linked secondary serves no UI of its own: every page is the primary's, same path and query. Unlinked (or in
        // fallback, which runs as standalone) the local UI below answers.
        if (config.server.primary && primaryLinkUp()) {
          return reply.redirect(new URL(req.url, config.server.primary.url).href, 302);
        }
        if (
          path === '/ospite' ||
          path === '/desk' ||
          path.startsWith('/desk/') ||
          path === '/chat' ||
          path.startsWith('/chat/')
        ) {
          const html = readFileSync(join(webRoot, 'index.html'), 'utf8').replace(
            '/manifest.webmanifest',
            path === '/ospite' ? '/guest.webmanifest' : '/desk.webmanifest',
          );
          return reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(html);
        }
        return reply.sendFile('index.html');
      };
      // `/` would get index.html from the static plugin; this route makes it a page route like the others.
      webScope.get('/', servePage);
      webScope.setNotFoundHandler(servePage);
    });
  }
  return app;
}
