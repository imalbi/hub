import { TRPCError } from '@trpc/server';
import type { Client } from './auth.ts';
import type { CoreConfig } from './config-schema.ts';

/** The modules whose data `target` (a module name or an action path) carries. */
function modulesOf(target: string) {
  const name = target.split('.')[0] ?? '';
  // Lavoro's mail check answers with the text of the owner's mail: closing Posta closes it too.
  return target.startsWith('lavoro.mailCheck') ? [name, 'mail'] : [name];
}

const closedIn = (closed: readonly string[], target: string) => modulesOf(target).find((name) => closed.includes(name));

/** Read on every call: the owner's change counts at once. */
export const isClosedToAgents = (config: CoreConfig, target: string) =>
  closedIn(config.mcp.closedModules, target) !== undefined;

/** Hub's own chat, the Brief written by a model, specialists and extraction (plan 264). Pages and buttons never ask. */
export const isClosedToAssistant = (config: Pick<CoreConfig, 'privacy'>, target: string) =>
  closedIn(config.privacy.closedToAssistant, target) !== undefined;

/** Hub's own names in the agent log: the assistant and extraction, which no token identifies. */
export const internalCallers: readonly string[] = ['assistente', 'extractor'];

/**
 * For a read that gathers several modules: the list that counts for this caller. Hub's own chat arrives as an agent
 * without an id, like a local MCP program, so only the name tells them apart.
 */
export function isClosedToCaller(
  { config, client, agentRequest }: { config: CoreConfig; client: Client; agentRequest?: boolean },
  target: string,
) {
  const internal = client.kind === 'agent' && client.agentId === 0 && internalCallers.includes(client.name);
  const isAgent = agentRequest || (client.kind === 'agent' && !internal);
  return isAgent ? isClosedToAgents(config, target) : isClosedToAssistant(config, target);
}

/**
 * For one module handing out another's data: the owner's own pages see all of it, a read made for a model or by an
 * agent only what is open to it.
 */
export function isHiddenFromReader(
  ctx: Parameters<typeof isClosedToCaller>[0] & { forModel?: boolean },
  target: string,
) {
  const reader = ctx.client.kind === 'agent' || ctx.agentRequest === true || ctx.forModel === true;
  return reader && isClosedToCaller(ctx, target);
}

export const closedToAgentsText = 'closed to agents';

/** The owner's choice in Impostazioni, for connected agents only: Hub's own assistant and the desk never ask here. */
export function assertOpenToAgents(config: CoreConfig, target: string) {
  const closed = closedIn(config.mcp.closedModules, target);
  if (closed !== undefined)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: `The module "${closed}" is ${closedToAgentsText}, by the owner's choice in Impostazioni`,
    });
}
