import { defineModule } from '../../core/module.ts';
import { createLinkedCalendar } from './calendar.ts';
import { createCalendarRouter } from './router.ts';

export const calendarModule = defineModule({
  name: 'calendar',
  coreDb: true,
  provides: ['calendar'],
  // A thread for the secretary's proposals; it answers no questions, so `chat` is false and the prompt is unused.
  specialist: { description: 'Agenda e proposte della segretaria', prompt: '', label: 'Calendario', chat: false },
  create({ db, capabilities }) {
    const { calendar, capability } = createLinkedCalendar(db);
    capabilities.register('calendar', capability);
    return { router: createCalendarRouter(calendar) };
  },
});
