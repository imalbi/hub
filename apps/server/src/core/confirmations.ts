import { isOwner, type Client } from './auth.ts';
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';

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
type Entry = Request & { id: string; expiresAt: number; finishedAt?: number; status: Status };

// A proposal being saved stays listed: it may be refused, and its card must still be there to say why.
const waiting = ({ status, proposal }: Entry) =>
  status.state === 'pending' || (proposal === true && status.state === 'running');

const KEEP_FINISHED_MS = 10 * 60_000;
// A proposal waits longer: the owner may read it, edit it and come back.
const TTL_MS = 120_000;
const PROPOSAL_TTL_MS = 10 * 60_000;
type Notice = Pick<Entry, 'id' | 'name' | 'action' | 'input' | 'expiresAt'> & {
  label: string;
  proposal: boolean;
  turnId: number | null;
  writer: string | null;
};

export function createConfirmations(
  now: () => number = Date.now,
  onRequest?: (entry: { id: string; name: string; action: string }) => void,
) {
  const entries = new Map<string, Entry>();
  const listeners = new Map<(items: Notice[]) => void, Client>();
  // Entries hold their `run` closure, so finished ones go after a grace period; `status` answers a gone id as expired.
  const updateExpiry = () => {
    for (const [id, entry] of entries) {
      if (entry.status.state === 'pending' && now() >= entry.expiresAt) entry.status = { state: 'expired' };
      if (entry.status.state === 'pending' || entry.status.state === 'running') continue;
      if (now() >= (entry.finishedAt ?? entry.expiresAt) + KEEP_FINISHED_MS) entries.delete(id);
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
  return {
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
      const ttl = request.proposal ? PROPOSAL_TTL_MS : TTL_MS;
      entries.set(id, { ...request, id, expiresAt: now() + ttl, status: { state: 'pending' } });
      for (const delay of [ttl, ttl + KEEP_FINISHED_MS]) setTimeout(emit, delay).unref();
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
      entry.status = { state: 'running' };
      emit();
      try {
        entry.status = { state: 'confirmed', result: await entry.run(edited) };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Action failed';
        // A proposal that fails on save must reach the card, not vanish as "ok"; it still waits, so Riprova works.
        if (entry.proposal) {
          entry.status = { state: 'pending' };
          emit();
          // A conflict keeps its code: the same tap can never work, and the card says so.
          const code = error instanceof TRPCError && error.code === 'CONFLICT' ? 'CONFLICT' : 'BAD_REQUEST';
          throw new TRPCError({ code, message });
        }
        entry.status = { state: 'failed', error: message };
      }
      entry.finishedAt = now();
      emit();
    },
    deny(id: string, client: Client = { kind: 'loopback' }) {
      const entry = requirePending(id);
      if (entry.deviceForbidden && !isOwner(client)) throw new TRPCError({ code: 'FORBIDDEN' });
      entry.status = { state: 'denied' };
      entry.finishedAt = now();
      emit();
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
