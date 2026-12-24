import { buildCoreContextSummary } from './context.ts';
import { defineModule } from '../../core/module.ts';
import { coreConfigSchema } from '../../core/config-schema.ts';
import { configSchema } from './config.ts';
import { mergeRouters, router } from '../../core/trpc.ts';
import { createBrief, createBriefRouter } from './brief.ts';
import { createCalendar, createLinkedCalendar } from './calendar.ts';
import { createCalendarSecretary } from './secretary.ts';
import { createCalendarRouter } from './router.ts';
import { calendarSearchSource } from './search.ts';

const CALENDAR_SPECIALIST_PROMPT = [
  'Sei lo specialista Calendario di Hub: aiuti con agenda, impegni, turni e promemoria.',
  'Rispondi in italiano chiaro, diretto e conciso.',
  'Usa prima i dati nel contesto; per altri giorni o per aggiungere, spostare o togliere un impegno chiama solo i tool `calendar.*`.',
  'Non inventare impegni, orari o date assenti dai dati o dai risultati dei tool.',
].join('\n');

export const calendarModule = defineModule({
  name: 'calendar',
  coreDb: true,
  provides: ['calendar', 'people'],
  personalData: { label: 'Calendario', holds: 'Impegni, turni, persone e luoghi' },
  specialist: {
    description: 'Agenda, impegni e proposte della segretaria',
    prompt: CALENDAR_SPECIALIST_PROMPT,
    label: 'Calendario',
    context: ({ db, isClosedToAssistant }) => (db ? buildCoreContextSummary(db, new Date(), isClosedToAssistant) : ''),
  },
  config: configSchema,
  create({
    db,
    capabilities,
    fetch,
    log,
    inbox,
    llmConfig,
    llmGate,
    nodeRole,
    onCapability,
    briefHours,
    briefDelivery = true,
    isClosedToAssistant,
    config,
  }) {
    const { calendar, capability } = createLinkedCalendar(db);
    capabilities.register('calendar', capability);
    capabilities.register('people', {
      list: () => calendar.contacts(),
      ensure: (name) => calendar.ensurePerson(name),
      rename: (id, name) => calendar.renamePerson(id, name),
      events: (id) => calendar.eventsWith(id),
    });
    const assistantConfig = typeof llmConfig === 'function' ? llmConfig() : llmConfig;
    // Without an LLM config there is nothing to brief with; the Brief then reports unavailable like a missing model.
    const brief = createBrief({
      db,
      config: assistantConfig ?? coreConfigSchema.shape.assistant.parse({}),
      fetcher: fetch,
      log,
      ...(llmGate ? { gate: llmGate } : {}),
      llm: () => capabilities.get('llm') ?? null,
      capabilities,
      // The e2e fake seeds Inbox rows itself: a Brief row would change every page's unread badge by test order.
      inbox: briefDelivery ? inbox : undefined,
      onCapability,
      hours: briefHours,
      isClosed: isClosedToAssistant,
    });
    if (nodeRole !== 'secondary' && briefDelivery) brief.start();
    const secretary = createCalendarSecretary({
      calendar: createCalendar(db),
      inbox,
      // A secondary holds a replica of the primary's calendar: only one node may remind, or each reminder lands twice.
      config: { ...config.secretary, enabled: config.secretary.enabled && nodeRole !== 'secondary' },
      log,
    });
    secretary.start();
    return {
      router: mergeRouters(createCalendarRouter(calendar), router({ brief: createBriefRouter(brief) })),
      search: calendarSearchSource(db),
      async close() {
        await brief.close();
        secretary.close();
      },
    };
  },
});
