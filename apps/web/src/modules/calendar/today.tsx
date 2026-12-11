import type { TodayDay, TodayLine } from '../../lib/module-ui.ts';
import { useNow } from '../../lib/use-now.ts';
import { addDays, localDay } from '../../lib/day.ts';
import { calendarLines } from './today-lines.ts';
import { useEvents } from './use-calendar.tsx';

export function useCalendarTodayLines(day: TodayDay): TodayLine[] | null {
  const today = localDay(new Date(useNow('clock')));
  const target = day === 'today' ? today : addDays(today, 1);
  const events = useEvents({ from: target, to: target }, 'today').data;
  return events ? calendarLines(events, day) : null;
}
