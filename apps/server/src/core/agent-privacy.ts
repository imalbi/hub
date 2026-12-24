import { TRPCError } from '@trpc/server';
import type { CoreConfig } from './config-schema.ts';

/** `target` is a module name or an action path. Read on every call: the owner's change counts at once. */
export const isClosedToAgents = (config: CoreConfig, target: string) =>
  config.mcp.closedModules.includes(target.split('.')[0] ?? '');

/** The owner's choice in Impostazioni, for connected agents only: Hub's own assistant and the desk never ask here. */
export function assertOpenToAgents(config: CoreConfig, target: string) {
  if (isClosedToAgents(config, target))
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: `The module "${target.split('.')[0]}" is closed to agents, by the owner's choice in Impostazioni`,
    });
}
