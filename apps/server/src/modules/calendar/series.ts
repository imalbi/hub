export type Series = {
  id: string;
  title: string;
  kind: 'event' | 'shift';
  person: string | null;
  source: string;
  fromDay: string;
  untilDay: string | null;
  /** Cycle length in days; null or missing is a weekly series. */
  every?: number | null;
  /**
   * Weekly: `weekday` 1-7. Cycle: `offset` 0..every-1 from `fromDay`. Monthly: `monthDay`; yearly: `month` and
   * `monthDay`, the same in every entry. Several entries on one day are its time pairs.
   */
  days: SeriesDay[];
};
export type SeriesDay = {
  weekday?: number;
  offset?: number;
  monthDay?: number;
  month?: number;
  start: string | null;
  end: string | null;
};

export type RuleKind = 'weekly' | 'cycle' | 'monthly' | 'yearly';

/** The kind is read from the fields of the first day, so monthly and yearly series need no column of their own. */
export function ruleKind({ every, days }: Pick<Series, 'every' | 'days'>): RuleKind {
  if (days[0]?.month !== undefined) return 'yearly';
  if (days[0]?.monthDay !== undefined) return 'monthly';
  return every ? 'cycle' : 'weekly';
}

/** Day 29, 30 or 31 of a shorter month is its last day. */
function onMonthDay(date: Date, monthDay: number) {
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  return date.getUTCDate() === Math.min(monthDay, last);
}

/** An occurrence key is its day, plus `:n` for the second and later time pair of that day (the first keeps the plain day). */
export const occurrenceKey = (day: string, slot: number) => (slot ? `${day}:${slot}` : day);
export const keyDay = (key: string) => key.slice(0, 10);

const MAX_EXPANSION_DAYS = 401;

export function expandSeries(series: Series, from: string, to: string, skips: readonly string[]) {
  const result: {
    id: string;
    title: string;
    day: string;
    start: string | null;
    end: string | null;
    kind: 'event' | 'shift';
    person: string | null;
    source: string;
    seriesId: string;
    seriesDay: string;
  }[] = [];
  const first = from > series.fromDay ? from : series.fromDay;
  const last = series.untilDay && series.untilDay < to ? series.untilDay : to;
  const skipped = new Set(skips);
  const startTime = Date.parse(`${series.fromDay}T00:00:00Z`);
  const lastTime = Date.parse(`${last}T00:00:00Z`);
  let count = 0;
  const kind = ruleKind(series);
  const happens = (item: SeriesDay, date: Date): boolean => {
    switch (kind) {
      case 'weekly':
        return item.weekday === (date.getUTCDay() || 7);
      case 'cycle':
        return item.offset === Math.round((date.getTime() - startTime) / 86_400_000) % (series.every ?? 1);
      case 'monthly':
        return onMonthDay(date, item.monthDay ?? 0);
      case 'yearly':
        return item.month === date.getUTCMonth() + 1 && onMonthDay(date, item.monthDay ?? 0);
    }
  };
  for (
    let date = new Date(`${first}T00:00:00Z`);
    date.getTime() <= lastTime && count < MAX_EXPANSION_DAYS;
    date.setUTCDate(date.getUTCDate() + 1), count++
  ) {
    const day = date.toISOString().slice(0, 10);
    const rules = series.days.filter((item) => happens(item, date));
    rules.forEach((rule, slot) => {
      const key = occurrenceKey(day, slot);
      if (skipped.has(key)) return;
      result.push({
        id: `series:${series.id}:${key}`,
        title: series.title,
        day,
        start: rule.start,
        end: rule.end,
        kind: series.kind,
        person: series.person,
        source: series.source,
        seriesId: series.id,
        seriesDay: key,
      });
    });
  }
  return result;
}
