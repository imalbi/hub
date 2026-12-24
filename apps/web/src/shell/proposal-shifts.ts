import { addDays } from '../lib/day.ts';

export const SHIFTS_ACTION = 'calendar.addShifts';

export type ShiftTimes = { start: string | null; end: string | null };
export type ReceivedShift = ShiftTimes & { day: string };
export type ShiftsInput = { person: string; days: ReceivedShift[]; replace: boolean };
/** What the calendar has on a received day, from `calendar.previewShifts`. */
export type ShiftsPreview = { day: string; usual: ShiftTimes[]; present: ShiftTimes[] };

export type ShiftRow = {
  day: string;
  /** Empty on a rest day. */
  times: string[];
  usual: string[];
  /** Whether the usual shifts of the day go away when this row is saved. */
  replaced: boolean;
  /** Everything received is already in the calendar and nothing would go away. */
  unchanged: boolean;
};

const isTime = (value: unknown): value is string | null => value === null || typeof value === 'string';

function isReceivedShift(value: unknown): value is ReceivedShift {
  if (typeof value !== 'object' || value === null) return false;
  const { day, start, end }: { day?: unknown; start?: unknown; end?: unknown } = value;
  return typeof day === 'string' && isTime(start) && isTime(end);
}

// A span longer than the action takes is refused by the server; the card only must not draw it all.
const MAX_SPAN_DAYS = 40;

/** The days of `rest`, the period without work the model may give in place of a list. */
function restDays(rest: unknown): string[] {
  if (typeof rest !== 'object' || rest === null) return [];
  const { from, to, except }: { from?: unknown; to?: unknown; except?: unknown } = rest;
  if (typeof from !== 'string' || typeof to !== 'string') return [];
  const out: unknown[] = Array.isArray(except) ? except : [];
  const days: string[] = [];
  for (let day = from; day <= to && days.length < MAX_SPAN_DAYS; day = addDays(day, 1))
    if (!out.includes(day)) days.push(day);
  return days;
}

export function shiftsInput(input: Readonly<Record<string, unknown>>): ShiftsInput {
  const listed = Array.isArray(input.days) ? input.days.filter(isReceivedShift) : [];
  const rest = restDays(input.rest).filter((day) => !listed.some((shift) => shift.day === day));
  const days = [...listed, ...rest.map((day) => ({ day, start: null, end: null }))];
  return {
    person: typeof input.person === 'string' ? input.person : '',
    days: days.toSorted((a, b) => `${a.day}${a.start}`.localeCompare(`${b.day}${b.start}`)),
    replace: input.replace !== false,
  };
}

const timesText = ({ start, end }: ShiftTimes) => [start, end].filter(Boolean).join(' - ');

/** One row per day, in order. Without a preview the rows only say what was received. */
export function shiftRows({ days, replace }: ShiftsInput, preview: readonly ShiftsPreview[] = []): ShiftRow[] {
  return [...new Set(days.map(({ day }) => day))].map((day) => {
    const work = days.filter((shift) => shift.day === day && shift.start !== null);
    const found = preview.find((entry) => entry.day === day);
    const usual = (found?.usual ?? []).map(timesText);
    const replaced = usual.length > 0 && (replace || work.length === 0);
    const added = work.some((shift) => !found?.present.some((entry) => timesText(entry) === timesText(shift)));
    return { day, times: work.map(timesText), usual, replaced, unchanged: found !== undefined && !added && !replaced };
  });
}

const localDate = (day: string) => {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number);
  return new Date(year, month - 1, date);
};
const format = (options: Intl.DateTimeFormatOptions) => {
  const formatter = new Intl.DateTimeFormat('it-IT', options);
  return (day: string) => formatter.format(localDate(day));
};
/** "giovedì 31 dicembre" */
export const longDay = format({ weekday: 'long', day: 'numeric', month: 'long' });
/** "gio 31 dicembre": Intl has no format with a short weekday and a long month in this order. */
export const mediumDay = (day: string) => `${format({ weekday: 'short' })(day)} ${dayMonth(day)}`;
/** "lun 4" */
export const shortDay = format({ weekday: 'short', day: 'numeric' });
const dayMonth = format({ day: 'numeric', month: 'long' });

/** Both ends of a span; the month is said once when it is the same. */
export function spanEnds(
  from: string,
  to: string,
): { from: string; to: string; weekdayFrom: string; weekdayTo: string } {
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  const date = String(localDate(from).getDate());
  return {
    from: sameMonth ? date : dayMonth(from),
    to: dayMonth(to),
    weekdayFrom: sameMonth ? `${format({ weekday: 'long' })(from)} ${date}` : longDay(from),
    weekdayTo: longDay(to),
  };
}

/** "dall'8", "all'11": the two dates that begin with a vowel sound. */
export const elides = (text: string) => /^(8|11)\b/.test(text);
