import { z } from 'zod';
import type { CatalogService } from './catalog.ts';
import { hasPcAccess } from './auth.ts';
import { moduleNameSchema } from './discovery.ts';
import { hostLocalProcedure, ownerProcedure, router } from './trpc.ts';

const sourceIdSchema = z.string().trim().min(1).max(64);

/**
 * Catalog administration router. Mounted only on the outer AppRouter (never in `registered`) and marked
 * `pageOnly`, so MCP agents and the LLM assistant can neither discover nor invoke it. The owner's paired desk
 * reads the state (an always-on server has no screen of its own); only the host itself changes it, because
 * installing runs new code on the server.
 */
export function createCatalogRouter(catalog: CatalogService) {
  return router({
    state: ownerProcedure.query(async ({ ctx }) => ({
      ...(await catalog.state()),
      canManage: ctx.client.kind === 'loopback' || (await hasPcAccess(ctx.db, ctx.client)),
    })),
    addSource: hostLocalProcedure
      .meta({
        label: 'Aggiungi catalogo',
        description: 'Register a trusted Git module catalog repository',
        pageOnly: true,
      })
      .input(z.object({ url: z.string().trim().min(1).max(2048) }))
      .mutation(({ input }) => catalog.addSource(input)),
    syncSource: hostLocalProcedure
      .meta({
        label: 'Aggiorna catalogo',
        description: 'Sync a registered Git module catalog repository',
        pageOnly: true,
      })
      .input(z.object({ id: sourceIdSchema }))
      .mutation(({ input }) => catalog.syncSource(input)),
    removeSource: hostLocalProcedure
      .meta({
        label: 'Rimuovi catalogo',
        description: 'Remove a registered Git module catalog repository',
        danger: true,
        pageOnly: true,
      })
      .input(z.object({ id: sourceIdSchema, confirmed: z.literal(true) }))
      .mutation(({ input }) => catalog.removeSource({ id: input.id })),
    install: hostLocalProcedure
      .meta({
        label: 'Installa modulo',
        description: 'Install a module from a registered Git catalog repository',
        danger: true,
        pageOnly: true,
      })
      .input(z.object({ sourceId: sourceIdSchema, name: moduleNameSchema, confirmed: z.literal(true) }))
      .mutation(({ input }) => catalog.installModule({ sourceId: input.sourceId, name: input.name })),
    update: hostLocalProcedure
      .meta({
        label: 'Aggiorna modulo',
        description: 'Update an installed catalog module from its registered repository',
        danger: true,
        pageOnly: true,
      })
      .input(z.object({ name: moduleNameSchema, confirmed: z.literal(true) }))
      .mutation(({ input }) => catalog.updateModule({ name: input.name })),
    remove: hostLocalProcedure
      .meta({
        label: 'Rimuovi modulo',
        description: 'Remove an installed catalog module while preserving its SQLite database',
        danger: true,
        pageOnly: true,
      })
      .input(z.object({ name: moduleNameSchema, confirmed: z.literal(true) }))
      .mutation(({ input }) => catalog.removeModule({ name: input.name })),
    applyChanges: hostLocalProcedure
      .meta({
        label: 'Ricostruisci e riavvia',
        description: 'Rebuild the web app and restart Hub to apply catalog changes',
        pageOnly: true,
      })
      .mutation(() => catalog.apply()),
  });
}
