import { z } from 'zod';
export const DEFAULT_DEVICE_TOKEN_TTL_DAYS = 90;
export type NodeRole = 'standalone' | 'primary' | 'secondary';

const briefHour = (day: string) => z.number().int().min(0).max(23).default(9).meta({ title: day, unit: 'ora' });

export const CLOUD_PRESETS = [
  { id: 'nvidia', name: 'NVIDIA', host: 'integrate.api.nvidia.com', url: 'https://integrate.api.nvidia.com/v1' },
  { id: 'groq', name: 'Groq', host: 'api.groq.com', url: 'https://api.groq.com/openai/v1' },
  {
    id: 'gemini',
    name: 'Gemini',
    host: 'generativelanguage.googleapis.com',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/',
  },
] as const;

export const cloudReasoningSchema = z.enum(['default', 'none', 'low', 'medium', 'high']);
export type CloudReasoning = z.infer<typeof cloudReasoningSchema>;

export const cloudProfileSchema = z.object({
  id: z.string().trim().min(1).max(40),
  name: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .meta({ title: 'Nome', description: 'Nome del profilo mostrato nel selettore.' }),
  url: z.string().trim().default('').meta({
    manual: true,
    title: 'Indirizzo',
    description:
      'Indirizzo base del provider compatibile OpenAI (per esempio https://api.groq.com/openai/v1). I dati della richiesta lasciano il server e vanno al provider. Vuoto = disattivato.',
  }),
  apiKey: z.string().trim().optional().meta({ secret: true, title: 'Chiave', description: 'Chiave API del provider.' }),
  model: z.string().trim().default('').meta({ title: 'Modello', description: 'Nome del modello del provider.' }),
  perMinute: z.number().int().min(1).max(40).default(30).meta({
    title: 'Richieste al minuto',
    description: 'Oltre questo numero la richiesta passa subito al modello locale.',
  }),
  reasoning: cloudReasoningSchema.default('default').meta({
    title: 'Ragionamento',
    description: 'Livello di ragionamento inviato al provider; Predefinito omette il parametro.',
    optionLabels: {
      default: 'Predefinito',
      none: 'Nessuno',
      low: 'Basso',
      medium: 'Medio',
      high: 'Alto',
    },
  }),
});
export type CloudProfile = z.infer<typeof cloudProfileSchema>;

const cloudObjectSchema = z.object({
  mode: z
    .enum(['fallback', 'preferred'])
    .default('fallback')
    .meta({
      title: 'Quando usarlo',
      description: 'Solo a PC spento, oppure prima del modello locale (il locale resta il ripiego).',
      optionLabels: { fallback: 'Solo a PC spento', preferred: 'Prima del locale' },
    }),
  active: z
    .string()
    .trim()
    .default('')
    .meta({ title: 'Profilo attivo', description: 'Identificativo del profilo cloud in uso. Vuoto = disattivato.' }),
  profiles: z
    .array(cloudProfileSchema)
    .max(8)
    .superRefine((profiles, ctx) => {
      const seen = new Set<string>();
      for (const [index, profile] of profiles.entries()) {
        if (seen.has(profile.id)) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'id'],
            message: `Duplicate cloud profile id: ${profile.id}`,
          });
        }
        seen.add(profile.id);
      }
    })
    .default([])
    .meta({ title: 'Profili', description: 'Profili cloud salvati.' }),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hostnameOf(url: unknown): string {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    return new URL(url.trim()).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function normalizeLegacyCloud(raw: unknown): unknown {
  if (!isRecord(raw) || 'profiles' in raw) return raw;
  if (!('url' in raw || 'model' in raw || 'apiKey' in raw || 'perMinute' in raw)) return raw;

  const host = hostnameOf(raw.url);
  const matched = CLOUD_PRESETS.find((preset) => preset.host === host);
  const primaryId = matched?.id ?? 'default';
  const primaryProfile: Record<string, unknown> = {
    id: primaryId,
    name: matched?.name ?? 'Predefinito',
    url: typeof raw.url === 'string' ? raw.url : (matched?.url ?? ''),
    ...(raw.apiKey !== undefined ? { apiKey: raw.apiKey } : {}),
    model: typeof raw.model === 'string' ? raw.model : '',
    ...(raw.perMinute !== undefined ? { perMinute: raw.perMinute } : {}),
    reasoning: 'low',
  };
  const inertPresets = CLOUD_PRESETS.filter((preset) => preset.id !== primaryId).map((preset) => ({
    id: preset.id,
    name: preset.name,
    url: preset.url,
    model: '',
    perMinute: 30,
    reasoning: 'default',
  }));
  return {
    ...('mode' in raw ? { mode: raw.mode } : {}),
    active: primaryId,
    profiles: [primaryProfile, ...inertPresets],
  };
}

export type CloudConfig = z.infer<typeof cloudObjectSchema>;

const assistantSchema = z.object({
  enabled: z
    .boolean()
    .default(false)
    .meta({ title: 'Attivo', description: 'Consente di chiedere azioni nella ricerca.' }),
  model: z
    .string()
    .min(1)
    .default('local:qwen4-35b-a3b-compact')
    .meta({ title: 'Modello', description: 'Nome del modello servito dal motore locale.' }),
  numCtx: z.number().int().min(1024).default(16384).meta({
    title: 'Contesto',
    description:
      'Numero massimo di token nel contesto del modello; deve corrispondere al parametro -c del motore locale.',
  }),
  parallel: z.number().int().min(1).max(4).default(1).meta({
    title: 'Richieste in parallelo',
    description:
      'Quante richieste possono girare insieme sul modello locale. N richieste fino a 16k token richiedono N x 16k token nel pool del motore (parametro -c del servizio).',
  }),
  cloud: z
    .preprocess(normalizeLegacyCloud, cloudObjectSchema)
    .default({ mode: 'fallback', active: '', profiles: [] })
    .meta({
      title: 'Modello cloud',
      description: 'Risponde quando il PC è spento, oppure prima del modello locale se scegli così.',
    }),
});

export const iaSettingsSchema = assistantSchema.pick({
  model: true,
  numCtx: true,
  parallel: true,
  cloud: true,
});

export const coreAssistantFormSchema = assistantSchema
  .pick({ enabled: true })
  .default({ enabled: false })
  .meta({ title: 'Assistente', description: 'Abilita le richieste nella ricerca; i modelli si impostano in IA.' });

export const coreConfigSchema = z.object({
  voice: z
    .strictObject({
      enabled: z.boolean().default(false),
      modelDir: z.string().trim().min(1).meta({ manual: true }),
      input: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .refine((value) => !value.includes('\0')),
      wake: z
        .strictObject({
          enabled: z.boolean().default(false),
          modelDir: z.string().trim().min(1).meta({ manual: true }),
          phrase: z.string().trim().min(1).max(80).default('Hey Mycroft'),
          threshold: z.number().min(0).max(1).default(0.25),
        })
        .optional(),
    })
    .optional(),
  assistant: assistantSchema
    .default({
      enabled: false,
      model: 'local:qwen4-35b-a3b-compact',
      numCtx: 16384,
      parallel: 1,
      cloud: { mode: 'fallback', active: '', profiles: [] },
    })
    .meta({ title: 'Assistente', description: 'Modello locale per le azioni richieste nella ricerca.' }),
  mcp: z
    .object({
      enabled: z
        .boolean()
        .default(true)
        .meta({ manual: true, title: 'Attivo', description: 'Consente agli agenti di collegarsi a Hub.' }),
      client: z
        .enum(['claude', 'codex'])
        .default('claude')
        .meta({
          title: 'Client',
          description: 'Quale agente usare per collegarsi a Hub e avviare le skill.',
          optionLabels: { claude: 'Claude Code', codex: 'Codex' },
        }),
      closedModules: z.array(z.string().trim().toLowerCase().min(1)).default([]).meta({
        manual: true,
        // Drawn by Impostazioni > Privacy, not by Sistema e agenti.
        hidden: true,
        title: 'Moduli chiusi agli agenti',
        description:
          'Nomi dei moduli che gli agenti collegati non possono leggere né usare, per esempio relazioni. La chat di Hub continua a usarli.',
      }),
    })
    .default({ enabled: true, client: 'claude', closedModules: [] })
    .meta({ title: 'MCP', description: 'Collegamento degli agenti a Hub.' }),
  privacy: z
    .object({
      closedToAssistant: z.array(z.string().trim().toLowerCase().min(1)).default([]).meta({
        manual: true,
        title: 'Moduli chiusi alla chat',
        description: 'Nomi dei moduli di cui la chat di Hub e il Brief scritto dal modello non ricevono i dati.',
      }),
      // Set by Hub when the list changes: older chat turns may quote a module that is closed now.
      changedAt: z.number().int().nonnegative().optional().meta({ manual: true }),
    })
    .default({ closedToAssistant: [] })
    .meta({ title: 'Privacy', description: 'Chi può usare i dati dei moduli.' }),
  jobs: z
    .object({
      maxConcurrent: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(2)
        .meta({ title: 'Job simultanei', description: 'Numero massimo di job eseguiti contemporaneamente.' }),
    })
    .default({ maxConcurrent: 2 })
    .meta({ title: 'Job', description: 'Limiti dei job in esecuzione.' }),
  backup: z
    .object({
      enabled: z
        .boolean()
        .default(true)
        .meta({ title: 'Attivo', description: 'Copia ogni giorno i dati di Hub nella cartella dei backup.' }),
      dir: z.string().min(1).optional().meta({
        manual: true,
        title: 'Cartella',
        description:
          'Dove salvare le copie; se vuota, accanto al database di Hub. Sullo stesso disco protegge da una migrazione sbagliata o da una cancellazione, non da un guasto: indica un altro disco o una cartella sincronizzata.',
      }),
    })
    .default({ enabled: true })
    .meta({ title: 'Backup', description: 'Copia giornaliera dei database di Hub.' }),
  brief: z
    .object({
      monday: briefHour('Lunedì'),
      tuesday: briefHour('Martedì'),
      wednesday: briefHour('Mercoledì'),
      thursday: briefHour('Giovedì'),
      friday: briefHour('Venerdì'),
      saturday: briefHour('Sabato'),
      sunday: briefHour('Domenica'),
    })
    .default({ monday: 9, tuesday: 9, wednesday: 9, thursday: 9, friday: 9, saturday: 9, sunday: 9 })
    .meta({ title: 'Brief del mattino', description: 'Ora in cui il Brief arriva nella Inbox, giorno per giorno.' }),
  server: z
    .object({
      role: z
        .enum(['standalone', 'primary', 'secondary'])
        .default('standalone')
        .meta({
          manual: true,
          title: 'Ruolo',
          description:
            'Modalità del nodo: standalone sul PC, primary sul server sempre acceso o secondario collegato al primario.',
          optionLabels: { standalone: 'Standalone', primary: 'Primario', secondary: 'Secondario' },
        }),
      // Where to listen. Loopback until the deck is paired; `0.0.0.0` (or a LAN address) opens Hub to the home network.
      host: z.string().min(1).default('127.0.0.1').meta({
        manual: true,
        title: 'Indirizzo di ascolto',
        description: 'Dove Hub accetta connessioni; 127.0.0.1 solo questo computer, 0.0.0.0 anche la rete di casa.',
      }),
      trustLoopback: z.boolean().default(true).meta({
        manual: true,
        title: 'Fidati di loopback',
        description:
          'Considera proprietarie le richieste da 127.0.0.1 senza token. Disattivalo sul server sempre acceso.',
      }),
      deviceTokenTtlDays: z.number().int().min(1).max(365).default(DEFAULT_DEVICE_TOKEN_TTL_DAYS).meta({
        title: 'Durata abbinamento',
        description:
          'Giorni dalla data di abbinamento prima di richiedere un nuovo codice. Vale anche per i dispositivi già abbinati.',
        unit: 'giorni',
      }),
      // Extra page origins allowed to open the WebSocket (the deck on the LAN); dev origins are built in.
      allowedOrigins: z.array(z.string().min(1)).default([]).meta({
        title: 'Origini consentite',
        description: 'Indirizzi di pagine extra che possono collegarsi, come il deck in rete locale.',
      }),
      wakeTargets: z
        .record(
          z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
          z.strictObject({
            mac: z.string().regex(/^([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/, 'Invalid MAC address'),
            broadcast: z.ipv4().default('255.255.255.255'),
          }),
        )
        .default({})
        .meta({
          manual: true,
          title: 'Dispositivi Wake-on-LAN',
          description: 'Computer raggiungibili con pacchetto Wake-on-LAN (solo da file di configurazione).',
        }),
      nodeId: z
        .string()
        .regex(/^[a-z][a-z0-9-]{1,31}$/)
        .default('hub')
        .meta({
          manual: true,
          title: 'Identità del nodo',
          description: 'Nome del nodo su Hub; un secondario deve avere un id proprio.',
        }),
      nodeTokenTtlDays: z.number().int().min(1).max(365).default(180).meta({
        manual: true,
        title: 'Durata del token del nodo',
        description: 'Giorni prima che il token del nodo richieda un nuovo abbinamento.',
        unit: 'giorni',
      }),
      primary: z
        .strictObject({
          url: z.url({ protocol: /^https?$/ }).meta({ manual: true }),
          tokenFile: z.string().min(1).optional().meta({ manual: true }),
          reconnectMs: z.number().int().min(1000).max(60000).default(5000),
        })
        .optional()
        .meta({
          manual: true,
          title: 'Nodo primario',
          description: 'Indirizzo del server sempre acceso; solo per un nodo secondario.',
        }),
      remotePolicy: z
        .strictObject({
          allowDanger: z.boolean().default(false),
          denyActions: z.array(z.string().min(1)).default(['system.powerOff', 'system.reboot']),
          allowModules: z.array(z.string().min(1)).optional(),
        })
        .default({ allowDanger: false, denyActions: ['system.powerOff', 'system.reboot'] })
        .meta({
          manual: true,
          title: 'Politica da remoto',
          description: 'Azioni e moduli che un nodo collegato può usare o rifiutare.',
        }),
      fallbackAfterMs: z.number().int().min(1000).max(86_400_000).default(60_000).meta({
        manual: true,
        title: 'Attesa prima del fallback',
        description: 'Millisecondi offline del nodo primario prima che il PC passi alla copia locale.',
      }),
    })
    .superRefine((server, ctx) => {
      if (server.role === 'secondary' && !server.primary)
        ctx.addIssue({ code: 'custom', path: ['primary'], message: 'server.role "secondary" needs server.primary' });
      if (server.role === 'secondary' && server.nodeId === 'hub')
        ctx.addIssue({ code: 'custom', path: ['nodeId'], message: 'a secondary needs its own server.nodeId' });
      if (server.role !== 'secondary' && server.primary)
        ctx.addIssue({
          code: 'custom',
          path: ['primary'],
          message: 'server.primary is only for server.role "secondary"',
        });
    })
    .default({
      role: 'standalone',
      host: '127.0.0.1',
      trustLoopback: true,
      allowedOrigins: [],
      deviceTokenTtlDays: DEFAULT_DEVICE_TOKEN_TTL_DAYS,
      wakeTargets: {},
      nodeId: 'hub',
      nodeTokenTtlDays: 180,
      remotePolicy: { allowDanger: false, denyActions: ['system.powerOff', 'system.reboot'] },
      fallbackAfterMs: 60_000,
    }),
  files: z
    .object({
      maxUploadMb: z
        .number()
        .positive()
        .max(1024)
        .default(25)
        .meta({ title: 'Dimensione massima', description: 'Peso massimo di un file caricato.', unit: 'MB' }),
    })
    .optional(),
  modules: z.record(z.string(), z.unknown()).optional(),
  deploy: z
    .object({
      kind: z.enum(['termux']).default('termux'),
      target: z.string().trim().min(1).meta({ manual: true }),
      remoteDir: z.string().trim().min(1).default('hub').meta({ manual: true }),
      modules: z.array(z.string().regex(/^[a-z][a-z\d-]{0,39}$/)).optional(),
      healthPort: z.number().int().min(1).max(65535).default(4180),
    })
    .optional(),
  // Names of modules that are switched off: not created at startup, their data untouched. Kept at the top level because
  // module slices belong to their own (often strict) schemas.
  modulesOff: z
    .array(z.string())
    .default([])
    .meta({ title: 'Moduli spenti', description: 'Nomi dei moduli da non avviare; i loro dati restano intatti.' }),
});
export type CoreConfig = z.infer<typeof coreConfigSchema>;
