import { isOwner, type Client } from './auth.ts';
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import type { createProposalStore } from './proposal-store.ts';

type Request = {
  agentId: number;
  name: string;
  action: string;
  input: unknown;
  deviceForbidden?: boolean;
  /** Action label shown on a proposal card. */
  label?: string;
  /** A proposal: the human may edit the input before confirming (`validate` checks the edit). */
  proposal?: boolean;
  /** The assistant turn that asked, and the specialist whose thread holds it (null: the main chat). */
  turnId?: number | null;
  writer?: string | null;
  validate?: (edited: unknown) => Promise<void>;
  run: (edited?: unknown) => Promise<unknown>;
};
type Status =
  | { state: 'pending' | 'running' | 'denied' | 'expired' }
  | { state: 'confirmed'; result: unknown }
  | { state: 'failed'; error: string };
type Entry = Request & { id: string; expiresAt: number; finishedAt?: number; status: Status; failure?: unknown };

export type ProposalHydrator = (row: {
  id: string;
  agentId: number;
  name: string;
  action: string;
  input: unknown;
  deviceForbidden: boolean;
  label: string;
  turnId: number | null;
  writer: string | null;
}) => {
  validate: (edited: unknown) => Promise<void>;
  run: (edited?: unknown) => Promise<unknown>;
} | null;

// A proposal being saved stays listed: it may be refused, and its card must still be there to say why.
const waiting = ({ status, proposal }: Entry) =>
  status.state === 'pending' || (proposal === true && status.state === 'running');

const KEEP_FINISHED_MS = 10 * 60_000;
// Danger actions keep a short window; proposals wait 24 hours (plan 295, O1).
const TTL_MS = 120_000;
const PROPOSAL_TTL_MS = 24 * 60 * 60_000;
type Notice = Pick<Entry, 'id' | 'name' | 'action' | 'input' | 'expiresAt'> & {
  label: string;
  proposal: boolean;
  turnId: number | null;
  writer: string | null;
};

export function createConfirmations(
  now: () => number = Date.now,
  onRequest?: (entry: { id: string; name: string; action: string }) => void,
  persistence?: {
    store: ReturnType<typeof createProposalStore>;
    hydrate?: ProposalHydrator;
  },
) {
  const entries = new Map<string, Entry>();
  const listeners = new Map<(items: Notice[]) => void, Client>();
  let hydrator = persistence?.hydrate;
  const store = persistence?.store;

  const scheduleEmit = (delay: number) => {
    setTimeout(emit, Math.max(0, delay)).unref();
  };

  // Entries hold their `run` closure, so finished ones go after a grace period; `status` answers a gone id as expired.
  const updateExpiry = () => {
    const currentNow = now();
    if (store) {
      for (const id of store.pruneExpired(currentNow)) {
        const entry = entries.get(id);
        if (entry && entry.status.state === 'pending') entry.status = { state: 'expired' };
      }
    }
    for (const [id, entry] of entries) {
      if (entry.status.state === 'pending' && currentNow >= entry.expiresAt) entry.status = { state: 'expired' };
      if (entry.status.state === 'pending' || entry.status.state === 'running') continue;
      if (currentNow >= (entry.finishedAt ?? entry.expiresAt) + KEEP_FINISHED_MS) entries.delete(id);
    }
  };
  const list = (client: Client) => {
    updateExpiry();
    return [...entries.values()]
      .filter((entry) => waiting(entry) && (!entry.deviceForbidden || isOwner(client)))
      .map(({ id, name, action, input, expiresAt, label, proposal, turnId, writer }) => ({
        id,
        name,
        action,
        input,
        expiresAt,
        label: label ?? action,
        proposal: proposal === true,
        turnId: turnId ?? null,
        writer: writer ?? null,
      }));
  };
  const emit = () => {
    for (const [listener, client] of listeners) listener(list(client));
  };
  const requirePending = (id: string) => {
    updateExpiry();
    const entry = entries.get(id);
    if (!entry || entry.status.state !== 'pending')
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Confirmation is no longer pending' });
    return entry;
  };
  const parseInputJson = (raw: string): unknown => {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  };
  return {
    attachHydrator(next: ProposalHydrator) {
      hydrator = next;
    },
    loadPersisted() {
      if (!store || !hydrator) return 0;
      const currentNow = now();
      store.dropInterrupted();
      store.pruneExpired(currentNow);
      let loaded = 0;
      for (const row of store.listLive(currentNow)) {
        if (entries.has(row.id)) continue;
        const input = parseInputJson(row.inputJson);
        const handlers = hydrator({
          id: row.id,
          agentId: row.agentId,
          name: row.name,
          action: row.action,
          input,
          deviceForbidden: row.deviceForbidden,
          label: row.label,
          turnId: row.turnId,
          writer: row.writer,
        });
        if (!handlers) continue;
        entries.set(row.id, {
          id: row.id,
          agentId: row.agentId,
          name: row.name,
          action: row.action,
          input,
          deviceForbidden: row.deviceForbidden,
          label: row.label,
          proposal: true,
          turnId: row.turnId,
          writer: row.writer,
          expiresAt: row.expiresAt.getTime(),
          status: { state: 'pending' },
          validate: handlers.validate,
          run: handlers.run,
        });
        const delay = row.expiresAt.getTime() - currentNow;
        scheduleEmit(delay);
        scheduleEmit(delay + KEEP_FINISHED_MS);
        loaded += 1;
      }
      if (loaded > 0) emit();
      return loaded;
    },
    subscribe(listener: (items: Notice[]) => void, client: Client = { kind: 'loopback' }) {
      listeners.set(listener, client);
      listener(list(client));
      return () => {
        listeners.delete(listener);
      };
    },
    request(request: Request) {
      if (![...listeners.values()].some((client) => !request.deviceForbidden || isOwner(client))) return null;
      const id = randomUUID();
      const createdAt = now();
      const ttl = request.proposal ? PROPOSAL_TTL_MS : TTL_MS;
      const expiresAt = createdAt + ttl;
      if (request.proposal && store) {
        store.save({
          id,
          agentId: request.agentId,
          name: request.name,
          action: request.action,
          label: request.label ?? request.action,
          inputJson: JSON.stringify(request.input ?? {}),
          deviceForbidden: request.deviceForbidden === true,
          turnId: request.turnId ?? null,
          writer: request.writer ?? null,
          expiresAt: new Date(expiresAt),
          status: 'pending',
          createdAt: new Date(createdAt),
        });
      }
      entries.set(id, { ...request, id, expiresAt, status: { state: 'pending' } });
      for (const delay of [ttl, ttl + KEEP_FINISHED_MS]) scheduleEmit(delay);
      emit();
      try {
        onRequest?.({ id, name: request.name, action: request.action });
      } catch {
        // Push delivery never blocks or fails confirmation requests.
      }
      return id;
    },
    async confirm(id: string, client: Client, edited?: unknown) {
      const entry = requirePending(id);
      if (!isOwner(client) && (client.kind !== 'device' || entry.deviceForbidden))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the PC can approve this action' });
      if (edited !== undefined) {
        if (!entry.proposal) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only a proposal can be edited' });
        try {
          await entry.validate?.(edited);
        } catch {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid proposal input' });
        }
      }
      if (entry.proposal && store && !store.claim(id))
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Confirmation is no longer pending' });
      entry.status = { state: 'running' };
      emit();
      let outcome: unknown;
      try {
        outcome = await entry.run(edited);
        entry.status = { state: 'confirmed', result: outcome };
        if (entry.proposal && store) store.delete(id);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Action failed';
        // A proposal that fails on save must reach the card, not vanish as "ok"; it still waits, so Riprova works.
        if (entry.proposal) {
          store?.release(id);
          entry.status = { state: 'pending' };
          emit();
          // A conflict keeps its code: the same tap can never work, and the card says so.
          const code = error instanceof TRPCError && error.code === 'CONFLICT' ? 'CONFLICT' : 'BAD_REQUEST';
          throw new TRPCError({ code, message });
        }
        entry.status = { state: 'failed', error: message };
        entry.failure = error;
      }
      entry.finishedAt = now();
      emit();
      return outcome;
    },
    deny(id: string, client: Client = { kind: 'loopback' }) {
      const entry = requirePending(id);
      if (entry.deviceForbidden && !isOwner(client)) throw new TRPCError({ code: 'FORBIDDEN' });
      if (entry.proposal && store) store.delete(id);
      entry.status = { state: 'denied' };
      entry.finishedAt = now();
      emit();
    },
    /** Why a confirmed action did not work, as it was thrown; undefined when it worked. */
    failure(id: string): TRPCError | undefined {
      const entry = entries.get(id);
      if (entry?.status.state !== 'failed') return undefined;
      return entry.failure instanceof TRPCError
        ? entry.failure
        : new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: entry.status.error });
    },
    status(id: string, agentId: number) {
      updateExpiry();
      const entry = entries.get(id);
      if (!entry) return { state: 'expired' } satisfies Status;
      if (entry.agentId !== agentId) throw new TRPCError({ code: 'NOT_FOUND', message: 'No such confirmation' });
      return entry.status;
    },
  };
}
