export const MIN_EVERY_MINUTES = 15;
export const DEFAULT_EVERY_MINUTES = 30;
export const DEFAULT_DAILY_TIME = '09:00';
export const ALL_WEEKDAYS_MASK = 127;

/** Weekdays in Monday-first display order, encoded as Date.getDay() values (0 = Sunday .. 6 = Saturday). */
export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

export type SkipReason = 'pc_off' | 'module_off' | 'unavailable';

export type NextRunWhen =
  | { kind: 'today'; time: string }
  | { kind: 'tomorrow'; time: string }
  | { kind: 'weekday'; jsDay: number; time: string }
  | { kind: 'date'; date: string; time: string };

export type LastRunWhen =
  | { kind: 'today'; time: string }
  | { kind: 'yesterday'; time: string }
  | { kind: 'weekday'; jsDay: number; time: string }
  | { kind: 'date'; date: string; time: string };

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Checks whether the string matches 24-hour HH:MM expected by the server schema. */
export function isValidTime(value: string): boolean {
  return TIME_RE.test(value);
}

/** Extracts the module prefix from a registry action path (e.g. "news.refresh" -> "news"). */
export function actionModuleName(action: string): string {
  const dot = action.indexOf('.');
  return dot > 0 ? action.slice(0, dot) : action;
}

export function hasWeekday(mask: number | null, jsDay: number): boolean {
  if (mask === null) return false;
  return (mask & (1 << jsDay)) !== 0;
}

/** Toggles one Date.getDay() bit, returning null when every bit clears so the server treats it as all days. */
export function toggleWeekday(mask: number | null, jsDay: number): number | null {
  const current = mask ?? 0;
  const next = current ^ (1 << jsDay);
  return next === 0 ? null : next;
}

/** Returns selected Date.getDay() values in Monday-first order, or empty when null/0/127 (meaning every day). */
export function activeWeekdaysInOrder(mask: number | null): number[] {
  if (mask === null || mask === 0 || mask === ALL_WEEKDAYS_MASK) return [];
  return WEEKDAY_ORDER.filter((day) => (mask & (1 << day)) !== 0);
}

/** Formats local HH:MM with zero padding. */
export function formatClock(timestamp: number): string {
  const d = new Date(timestamp);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Formats an uppercase-leading short Italian weekday list ("Lun, mer, ven") from Monday-first jsDay entries. */
export function joinWeekdayAbbreviations(jsDays: number[], shortNames: Record<number, string>): string {
  if (jsDays.length === 0) return '';
  return jsDays
    .map((day, index) => {
      const label = shortNames[day] ?? '';
      if (index === 0) return capitalize(label);
      return label.toLowerCase();
    })
    .join(', ');
}

export function capitalize(value: string): string {
  if (!value) return value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function startOfLocalDay(timestamp: number): number {
  const d = new Date(timestamp);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function localDayOffset(timestamp: number, now: number): number {
  return Math.round((startOfLocalDay(timestamp) - startOfLocalDay(now)) / 86_400_000);
}

const shortDateFormatter = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short' });

export function nextRunParts(nextRunAt: number | null, now: number): NextRunWhen | null {
  if (nextRunAt === null) return null;
  const offset = localDayOffset(nextRunAt, now);
  const time = formatClock(nextRunAt);
  if (offset === 0) return { kind: 'today', time };
  if (offset === 1) return { kind: 'tomorrow', time };
  if (offset >= 2 && offset <= 6) return { kind: 'weekday', jsDay: new Date(nextRunAt).getDay(), time };
  return { kind: 'date', date: shortDateFormatter.format(new Date(nextRunAt)), time };
}

export function lastRunWhenParts(lastRunAt: number | null, now: number): LastRunWhen | null {
  if (lastRunAt === null) return null;
  const offset = localDayOffset(lastRunAt, now);
  const time = formatClock(lastRunAt);
  if (offset === 0) return { kind: 'today', time };
  if (offset === -1) return { kind: 'yesterday', time };
  if (offset <= -2 && offset >= -6) return { kind: 'weekday', jsDay: new Date(lastRunAt).getDay(), time };
  return { kind: 'date', date: shortDateFormatter.format(new Date(lastRunAt)), time };
}

/**
 * Maps known fixed PRECONDITION_FAILED skip messages from scheduler.ts into closed UI reasons.
 * Unknown messages and failed runs are never exposed verbatim because lastMessage can contain private details.
 */
export function classifySkipReason(lastOutcome: string | null, lastMessage: string | null): SkipReason | null {
  if (lastOutcome !== 'skipped' || !lastMessage) return null;
  if (lastMessage === 'Peer node offline') return 'pc_off';
  if (lastMessage === 'Module is off') return 'module_off';
  if (lastMessage === 'Action unavailable') return 'unavailable';
  return null;
}

export function outcomeTone(lastOutcome: string | null, enabled: boolean): 'success' | 'danger' | 'muted' {
  if (!enabled) return 'muted';
  if (lastOutcome === 'ok') return 'success';
  if (lastOutcome === 'failed') return 'danger';
  return 'muted';
}
