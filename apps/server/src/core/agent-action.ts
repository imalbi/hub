import { z } from 'zod';
import { callTRPCProcedure, type AnyRouter } from '@trpc/server';
import type { Context } from './trpc.ts';
import type { createConfirmations } from './confirmations.ts';
import { listActions, validateActionInput } from './registry.ts';
import { recordAgentCall } from './agent-audit.ts';
import { assertOpenToAgents } from './agent-privacy.ts';

export type ListedAction = ReturnType<typeof listActions>[number];
export type ActionRefused = (action: ListedAction) => boolean;

/** Lists actions visible to agents and the assistant, dropping modules that are offline and actions refused by a peer. */
export function listAgentActions(
  router: AnyRouter,
  hidden?: ReadonlySet<string>,
  isRefused?: ActionRefused,
): ListedAction[] {
  return listActions(router, hidden).filter((action) => !isRefused?.(action));
}

export async function callAgentAction(
  router: AnyRouter,
  confirmations: ReturnType<typeof createConfirmations>,
  context: Context,
  client: Extract<Context['client'], { kind: 'agent' }>,
  name: string,
  args: Record<string, unknown> = {},
  {
    internal = false,
    propose = false,
    askedIn,
    onConfirmed,
    confirmedExecution,
  }: {
    /** Hub's own assistant and extraction. Anyone else is a connected agent, kept out of the modules closed to agents. */
    internal?: boolean;
    /** The assistant's changes to the owner's data: wait for a human tap, which may edit the input. */
    propose?: boolean;
    /** The assistant's message this call answers, so its card stands under it. */
    askedIn?: { turnId: number | null; writer: string | null };
    /** Runs after a confirmed action succeeds, with the input really saved (the owner may have edited it). */
    onConfirmed?: (input: unknown, result: unknown) => void;
    confirmedExecution?: { deviceForbidden: boolean; run: (invoke: () => Promise<unknown>) => Promise<unknown> };
  } = {},
) {
  const db = context.db;
  const started = Date.now();
  const action = listActions(router)
    .filter((action) => !action.pageOnly)
    .find(({ path }) => path === name);
  let result: unknown;
  let isError = false;
  try {
    if (!internal) assertOpenToAgents(context.config, name);
    if (!action) throw new Error('Unknown tool');
    const input = action.schema === null ? undefined : (args ?? {});
    const ctx: Context = { ...context, client };
    const invoke = (context: Context, raw: unknown) =>
      callTRPCProcedure({
        router,
        path: action.path,
        type: action.kind,
        ctx: context,
        getRawInput: async () => raw,
        signal: undefined,
        batchIndex: 0,
      });
    if (action.danger || propose || confirmedExecution) {
      const id = confirmations.request({
        agentId: client.agentId,
        name: client.name,
        action: action.path,
        input,
        deviceForbidden: action.deviceForbidden || confirmedExecution?.deviceForbidden,
        label: action.label,
        proposal: propose,
        ...askedIn,
        validate: async (edited) => {
          await validateActionInput(router, action.path, z.record(z.string(), z.unknown()).parse(edited));
        },
        run: async (edited) => {
          // It runs as the owner: closed while waiting, nothing further on would stop it.
          if (!internal) assertOpenToAgents(context.config, action.path);
          const chosen = edited ?? input;
          const execute = () =>
            invoke(
              { ...ctx, client: { kind: 'loopback' }, agentRequest: true },
              action.danger ? { ...args, confirmed: true } : chosen,
            );
          const saved = await (confirmedExecution ? confirmedExecution.run(execute) : execute());
          onConfirmed?.(chosen, saved);
          return saved;
        },
      });
      // Owner, 2026-12-11: a spoken reminder with no screen to confirm on still saves the Post-it, as before 195.
      const unattendedNote = propose && !action.danger && !confirmedExecution && action.path === 'notes.add';
      if (id) result = { status: 'awaiting confirmation', id };
      else if (unattendedNote) result = await invoke(ctx, input);
      else throw new Error('No desk or deck client connected');
    } else result = await invoke(ctx, input);
  } catch (error) {
    isError = true;
    result = { error: error instanceof Error ? error.message : 'Action failed' };
  }
  await recordAgentCall(db, {
    agentId: client.agentId || null,
    name: client.name,
    action: name,
    input: args ?? {},
    result,
    durationMs: Date.now() - started,
  });
  return { result, isError };
}
