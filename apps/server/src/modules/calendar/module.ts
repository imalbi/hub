import { defineModule } from '../../core/module.ts';
import { createLinkedCalendar } from './calendar.ts';
import { createCalendarRouter } from './router.ts';

export const calendarModule = defineModule({
  name: 'calendar',
  coreDb: true,
  provides: ['calendar'],
  create({ db, capabilities }) {
    const { calendar, capability } = createLinkedCalendar(db);
    capabilities.register('calendar', capability);
    return { router: createCalendarRouter(calendar) };
  },
});
