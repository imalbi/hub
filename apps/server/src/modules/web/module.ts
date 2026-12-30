import { z } from 'zod';
import { defineModule } from '../../core/module.ts';
import { createWebRouter } from './router.ts';

const configSchema = z
  .object({
    apiKey: z.string().trim().optional().meta({
      secret: true,
      title: 'Chiave Tavily',
      description: 'Si crea su app.tavily.com: 1.000 ricerche al mese gratis, senza carta.',
    }),
  })
  .optional();

export const webModule = defineModule({
  name: 'web',
  benefit: 'le risposte che stanno sul web, con le pagine da cui vengono',
  runsOn: 'any',
  config: configSchema,
  setupNote: (config) => (configSchema.parse(config)?.apiKey ? undefined : 'manca la chiave di Tavily'),
  create({ config, fetch }) {
    return { router: createWebRouter(fetch, config?.apiKey) };
  },
});
