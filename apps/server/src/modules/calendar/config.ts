import { z } from 'zod';

export const configSchema = z
  .object({
    secretary: z
      .object({
        enabled: z.boolean().default(true).meta({
          title: 'Attivo',
          description: 'Scrive un promemoria in Inbox prima degli eventi in calendario.',
        }),
        leadMinutes: z.number().int().min(5).max(180).default(30).meta({
          title: 'Anticipo',
          description: 'Minuti prima di un evento in cui inviare il promemoria.',
          unit: 'minuti',
        }),
      })
      .default({ enabled: true, leadMinutes: 30 })
      .meta({
        title: 'Promemoria calendario',
        description: 'Avvisa in Inbox prima degli appuntamenti in calendario.',
      }),
  })
  .default({ secretary: { enabled: true, leadMinutes: 30 } });

export type SecretaryConfig = z.output<typeof configSchema>['secretary'];
