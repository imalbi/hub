import { coreConfigSchema, iaSettingsSchema } from '../../core/config-schema.ts';
import { llmGate } from '../../core/llm-gate.ts';
import { defineModule } from '../../core/module.ts';
import { agentOrOwnerProcedure, router } from '../../core/trpc.ts';
import { createIaService } from './service.ts';

export const iaModule = defineModule({
  name: 'ia',
  benefit: "il modello che risponde all'assistente e scrive i pareri",
  coreDb: true,
  provides: ['llm'],
  runsOn: 'any',
  settingsSchema: iaSettingsSchema,
  create({ db, fetch, log, capabilities, llmConfig, llmGate: gate, nodeRole }) {
    const config = llmConfig ?? coreConfigSchema.parse({}).assistant;
    const service = createIaService({
      config,
      role: nodeRole ?? 'standalone',
      fetch,
      gate: gate ?? llmGate,
      db,
      log,
    });
    capabilities.register('llm', service.capability);
    return {
      router: router({
        status: agentOrOwnerProcedure.query(() => service.status()),
      }),
    };
  },
});
