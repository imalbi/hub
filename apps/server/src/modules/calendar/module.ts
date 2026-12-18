import { buildCoreContextSummary } from '../../core/assistant-context.ts';
import { defineModule } from '../../core/module.ts';
import { createLinkedCalendar } from './calendar.ts';
import { createCalendarRouter } from './router.ts';

const CALENDAR_SPECIALIST_PROMPT = [
  'Sei lo specialista Calendario di Hub: aiuti con agenda, impegni, turni e promemoria.',
  'Rispondi in italiano chiaro, diretto e conciso.',
  'Usa prima i dati nel contesto; per altri giorni o per aggiungere, spostare o togliere un impegno chiama solo i tool `calendar.*`.',
  'Non inventare impegni, orari o date assenti dai dati o dai risultati dei tool.',
].join('\n');

export const calendarModule = defineModule({
  name: 'calendar',
  coreDb: true,
  provides: ['calendar'],
  specialist: {
    description: 'Agenda, impegni e proposte della segretaria',
    prompt: CALENDAR_SPECIALIST_PROMPT,
    label: 'Calendario',
    context: ({ db }) => (db ? buildCoreContextSummary(db) : ''),
  },
  create({ db, capabilities }) {
    const { calendar, capability } = createLinkedCalendar(db);
    capabilities.register('calendar', capability);
    return { router: createCalendarRouter(calendar) };
  },
});
