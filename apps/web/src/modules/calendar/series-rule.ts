/** One time pair of a series day. `key` is the ISO weekday (weekly) or the 0-based cycle offset (cycle). */
export type RuleRow = { key: number; start: string | null; end: string | null };

/** Monthly (`month` null) or yearly; null for a weekly or cycle series. */
export type DateRule = { month: number | null; monthDay: number } | null;
export type RuleKind = 'weekly' | 'cycle' | 'monthly' | 'yearly';

export function ruleKind(every: number | null, date: DateRule): RuleKind {
  if (date) return date.month === null ? 'monthly' : 'yearly';
  return every === null ? 'weekly' : 'cycle';
}

/** The monthly or yearly rule a `YYYY-MM-DD` day stands for. */
export const dateFrom = (day: string, yearly: boolean) => ({
  month: yearly ? Number(day.slice(5, 7)) : null,
  monthDay: Number(day.slice(8, 10)),
});

/** 29 for February: the yearly picker accepts the leap day. */
export const monthLength = (month: number) => new Date(Date.UTC(2024, month, 0)).getUTCDate();

const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

// Same reading as the server's `span` (calendar.ts): no end is one minute, an end before the start runs past midnight.
function span({ start, end }: RuleRow): [number, number] | null {
  if (!start) return null;
  const from = minutes(start);
  if (!end) return [from, from + 1];
  const to = minutes(end);
  return [from, to > from ? to : to + 1440];
}

/** The keys whose pairs the server would refuse: two or more on one day that overlap or lack a start. */
export function overlappingKeys(rows: readonly RuleRow[]) {
  const bad = new Set<number>();
  for (const row of rows) {
    const same = rows.filter((other) => other.key === row.key);
    const spans = same.map(span);
    if (
      same.length > 1 &&
      spans.some((a, i) => spans.some((b, j) => j > i && (!a || !b || (a[0] < b[1] && b[0] < a[1]))))
    )
      bad.add(row.key);
  }
  return bad;
}

const short = (time: string) => time.replace(/^0/, '').replace(/:00$/, '');
/** "7-15", "7-10 15-20", "9" for a start alone; rows in the order given. */
export const pairsText = (rows: readonly RuleRow[]) =>
  rows
    .map((row) => (row.start ? (row.end ? `${short(row.start)}-${short(row.end)}` : short(row.start)) : ''))
    .join(' ');

/** For each of `count` days from the cycle's day 1: the cycle offset and its pairs, empty on a rest day. */
export function cyclePreview(rows: readonly RuleRow[], every: number, count: number) {
  return Array.from({ length: count }, (_, index) => {
    const key = index % every;
    return { index, key, rows: rows.filter((row) => row.key === key) };
  });
}
