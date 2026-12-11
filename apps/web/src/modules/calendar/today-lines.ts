import type { TodayDay, TodayLine } from '../../lib/module-ui.ts';
import { m } from '../../paraglide/messages.js';
import type { CalendarEvent } from './days.ts';

/** Oggi lists events and shifts by start time; tomorrow without either says so (step 87). Someone else's are quiet, named by the chip. */
export function calendarLines(events: readonly CalendarEvent[], day: TodayDay): TodayLine[] | null {
  if (!events.length) return day === 'tomorrow' ? [{ id: 'calendar-none', text: m.calendar_tomorrow_none() }] : null;
  return events.map((event) => {
    const time = event.start ?? '';
    return {
      id: `calendar-${event.id}`,
      chip: event.whose === 'owner' ? m.calendar_chip() : event.whose,
      ...(event.whose === 'owner' ? {} : { quiet: true }),
      text:
        event.kind === 'shift'
          ? m.calendar_today_shift({ start: time, end: event.end ?? '' })
          : time
            ? `${time} ${event.title}`
            : event.title,
      href: '/desk/calendar',
    };
  });
}
