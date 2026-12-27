import { m } from '../../paraglide/messages.js';
import type { DateRule } from './series-rule.ts';

export const monthName = (month: number) =>
  new Intl.DateTimeFormat('it-IT', { month: 'long', timeZone: 'UTC' }).format(Date.UTC(2024, month - 1, 1));

/** "Ogni mese, il 5", "Ogni anno, l'8 marzo". */
export function ruleLabel({ month, monthDay }: NonNullable<DateRule>) {
  const day =
    monthDay === 1
      ? m.calendar_on_first()
      : monthDay === 8 || monthDay === 11
        ? m.calendar_on_day_elided({ day: monthDay })
        : m.calendar_on_day({ day: monthDay });
  return month === null
    ? m.calendar_rule_monthly({ on: day })
    : m.calendar_rule_yearly({ on: day, month: monthName(month) });
}

/** The label of a rule as the server stores it (`days` of a series or of a proposed one); null for weekly and cycle. */
export function daysRuleLabel(days: unknown) {
  const first: unknown = Array.isArray(days) ? days[0] : null;
  if (typeof first !== 'object' || first === null || !('monthDay' in first) || typeof first.monthDay !== 'number')
    return null;
  const month = 'month' in first && typeof first.month === 'number' ? first.month : null;
  return ruleLabel({ month, monthDay: first.monthDay });
}
