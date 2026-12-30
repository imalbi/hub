import { notifyDataChange } from './data-changes.ts';
import type { Files } from './files.ts';
import { initTRPC, TRPCError } from '@trpc/server';
import { hasAgentPcAccess, isOwner, type Client, type DeviceSockets, type NodeSockets } from './auth.ts';
import { errorIssues, errorReason, hiddenFailure } from './errors.ts';
import type { CoreConfig } from './config-schema.ts';
import type { Db } from '../db/index.ts';
import type { Run } from './exec.ts';
import type { createJobRunner } from './jobs.ts';
import type { AssistantTurn } from './assistant-history.ts';
/** Registry metadata for an action (a mutation). Later steps derive LLM tools and the danger check from it. */
export type ActionMeta = {
  /** Short Italian label shared by registry interfaces. */
  label: string;
  /** English, written for an LLM: what the action does, not how it is labelled in the UI. */
  description: string;
  /** Refused unless the input carries `confirmed: true`, set only by a hold-to-confirm (see `confirmDanger`). */
  danger?: boolean;
  /** Runs only on the node that owns the data: a remote caller (secondary, peer) is always refused (`core/remote-policy.ts`). */
  primaryOnly?: boolean;
  /** Paired devices cannot execute or approve this action. */
  deviceForbidden?: boolean;
  /** Set by `guestProcedure`: the only procedures a guest can call. */
  guest?: boolean;
  /** Set by the owner and host-local base procedures: an agent is refused unless `desktopLauncher` and its `pc_access` allow it. */
  ownerOnly?: boolean;
  /** Opens something on the PC (a file, a folder, a terminal): an agent the owner switched "Può usare il PC" on may call it even though it is owner-only. */
  desktopLauncher?: boolean;
  /** Only its own page runs it: left out of the palette and of MCP, so no agent can call it even with the owner's confirmation (sending mail). */
  pageOnly?: boolean;
  /** Opt-in read-only query offered to the local assistant to answer questions from Hub data. */
  assistantRead?: boolean;
  /** False keeps the action out of the assistant's tools; the palette and MCP still list it. */
  assistant?: boolean;
  /** False keeps the action out of the command palette only; its page, MCP and the assistant still have it. */
  palette?: boolean;
  /** A change to the owner's data: from the assistant it becomes a pending proposal (tap Aggiungi, edit or cancel) instead of running. MCP agents still call it directly. */
  propose?: boolean;
  /** For a proposal: whether the input `next`, said as a correction, takes the place of the waiting `old` without losing anything it holds. */
  corrects?: (old: unknown, next: unknown) => boolean;
  /** For a proposal: whether `next` and the waiting `old` cannot both be saved, so `old` goes away whatever the message says. */
  supersedes?: (old: unknown, next: unknown) => boolean;
  /** Takes no input and can be scheduled via `core/scheduler.ts`. */
  schedulable?: boolean;
  /** Single-action node placement override (e.g. `capability:desktop`) forwarded from primary to secondary. */
  runsOn?: `capability:${string}`;
  /** Fire-and-forget primary action callable by a paired secondary via a `report` node-link frame. */
  nodeReport?: boolean;
  /** Opt-in action callable from the desktop bar through `bar.run` (and `bar-ask` on the primary). */
  fromBar?: boolean;
  job?: boolean;
  timeoutMs?: number;
};

export type Context = {
  db: Db;
  run: Run;
  jobs: ReturnType<typeof createJobRunner>;
  config: CoreConfig;
  files: Files;
  /** Who is calling, decided once per request (per connection for a WebSocket) in `createContext`. */
  client: Client;
  /** A human approved a pending agent action; settings still enforce the agent's limits. */
  agentRequest?: boolean;
  /** Set by Hub's chat: what this call reads goes into a model prompt, though the owner is asking. */
  forModel?: boolean;
  /** Set by the scheduler only: nobody is waiting for the run, so an action may keep it out of the Job history. */
  scheduled?: boolean;
  /** The request carried the per-boot host token (a script on the host), not the desk or deck chat. */
  viaHostToken?: boolean;
  /** Internal voice-to-assistant association, never accepted from request input. */
  assistantTurn?: AssistantTurn;
  remoteAddress: string;
  /** The web page that sent the request, when it refreshes by itself what the request writes (`changes.onData`). */
  page?: string | undefined;
  sockets: DeviceSockets;
  /** The open sockets of each paired node, so re-pairing a node id can close the old ones. Optional only so test and
   * module contexts need not build one; every context `server.ts` builds passes it. */
  nodeSockets?: NodeSockets;
  /** Restart once the response to this request is sent (only a settings save asks); false when nothing will restart. */
  restart: () => boolean;
};

const t = initTRPC
  .context<Context>()
  // Base procedures carry access rules before an action adds its registry label and description.
  .meta<ActionMeta | (Omit<ActionMeta, 'label' | 'description'> & { label?: never; description?: never })>()
  .create({
    isDev: false,
    errorFormatter({ shape, error }) {
      const data = { ...shape.data, reason: errorReason(error), issues: errorIssues(error) };
      // Mask unexpected uncaught causes while keeping explicit domain TRPCError messages (no cause) intact.
      if (error.code === 'INTERNAL_SERVER_ERROR' && error.cause !== undefined) {
        return { ...shape, message: 'Internal server error', data };
      }
      return { ...shape, data };
    },
  });

export const router = t.router;
export const mergeRouters = t.mergeRouters;

// Runs before input validation, so a missing confirmation is PRECONDITION_FAILED whatever else the input lacks. The
// danger mutations also declare `confirmed: z.literal(true)`, which makes the web client pass it.
const confirmDanger = t.middleware(async ({ ctx, meta, getRawInput, next }) => {
  if (meta?.danger) {
    if (ctx.client.kind === 'agent')
      throw new TRPCError({ code: 'FORBIDDEN', message: 'An agent cannot confirm this action' });
    const input = await getRawInput();
    if (!(typeof input === 'object' && input !== null && 'confirmed' in input && input.confirmed === true))
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Hold to confirm this action' });
  }
  return next();
});

// Modules that cache derived data (the Calendario's prepared Brief) filter these by path themselves.
const announceChange = t.middleware(async ({ ctx, path, type, next }) => {
  const result = await next();
  const hidden = result.ok ? hiddenFailure(result.data, type) : null;
  if (hidden) {
    const message = `${path} failed without throwing`;
    // A likely one may be a write that worked: an error would invite the owner to repeat it, so only tests refuse it.
    if (hidden === 'certain' || process.env.NODE_ENV === 'test')
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message });
    console.warn(message);
  }
  if (result.ok && type === 'mutation') notifyDataChange(ctx.db, path, ctx.page);
  return result;
});

/** Anyone, even an unpaired device. Only `pairing.redeem` uses it. */
export const publicProcedure = t.procedure.use(confirmDanger).use(announceChange);

/** The PC, a paired device or an agent. Never a guest. */
export const protectedProcedure = publicProcedure.use(({ ctx, next }) => {
  // Named one by one: a new kind of caller is refused until someone decides about it here.
  const { client } = ctx;
  const known =
    client.kind === 'loopback' ||
    client.kind === 'agent' ||
    (client.kind === 'device' && Date.now() < client.expiresAt);
  // Not UNAUTHORIZED: that tells the page its pairing is gone, and one stray call would unpair the guest's phone.
  if (client.kind === 'guest') throw new TRPCError({ code: 'FORBIDDEN', message: 'Not for a guest' });
  if (!known) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Pair this device first' });
  return next();
});

/**
 * A guest only (someone who is not the owner, paired with a `guest` code), and nothing else a guest can reach. Answer
 * from an allowlist of fields. `router-guest.test.ts` calls every procedure as a guest and lists the ones that answer.
 */
export const guestProcedure = publicProcedure
  .meta({ guest: true, pageOnly: true, assistant: false, deviceForbidden: true })
  .use(({ ctx, next }) => {
    // A revoked guest is nobody: UNAUTHORIZED sends the phone back to the pairing screen.
    if (ctx.client.kind === 'anonymous')
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Pair this device first' });
    if (ctx.agentRequest || ctx.client.kind !== 'guest')
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Only a guest can do this' });
    if (Date.now() >= ctx.client.expiresAt)
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Pair this device first' });
    return next();
  });

/** Binds a declared job's registry path and timeout to the handler's fixed command. */
export const jobProcedure = protectedProcedure.use(({ ctx, meta, path, next }) => {
  if (!meta?.job) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Job metadata required' });
  return next({
    ctx: { startJob: (bin: string, args: string[]) => ({ jobId: ctx.jobs.start(path, bin, args, meta.timeoutMs) }) },
  });
});

/** The owner (host loopback or paired `owner-desk` browser): device administration, settings, and confirmations. */
export const ownerProcedure = protectedProcedure
  .meta({ deviceForbidden: true, ownerOnly: true })
  .use(async ({ ctx, meta, next }) => {
    // Read on each call, so the owner's switch takes effect at once; only launchers, never settings or devices.
    if (!isOwner(ctx.client) && !(meta?.desktopLauncher && (await hasAgentPcAccess(ctx.db, ctx.client))))
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the PC can do this' });
    return next();
  });

/** Settings exposed to agents remain unavailable to deck devices. */
export const agentOrOwnerProcedure = protectedProcedure.meta({ deviceForbidden: true }).use(({ ctx, next }) => {
  if (!isOwner(ctx.client) && ctx.client.kind !== 'agent')
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the PC or an agent can do this' });
  return next();
});

/** Strict TCP loopback on the running host only (owner-desk pairing code minting, local voice, catalog install). */
export const hostLocalProcedure = protectedProcedure
  .meta({ deviceForbidden: true, ownerOnly: true })
  .use(({ ctx, next }) => {
    if (ctx.client.kind !== 'loopback') throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the PC can do this' });
    return next();
  });

export const loopbackProcedure = ownerProcedure;
export const agentOrLoopbackProcedure = agentOrOwnerProcedure;
