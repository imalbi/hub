export type DayJob = { id: string; status: string; startedAt: number; endedAt: number | null };

export type DayGroup<T extends DayJob> = {
  /** Local calendar day of the group (an opaque key). */
  key: string;
  startedAt: number;
  /** Longest duration in the group (ms), at least 1, the scale of the row bars. */
  longest: number;
  jobs: T[];
};

function dayKey(at: number) {
  const d = new Date(at);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function jobDuration(job: DayJob, now: number) {
  return Math.max(0, (job.endedAt ?? now) - job.startedAt);
}

/** Jobs grouped by local day in the order given (the server sends newest first). */
export function groupByDay<T extends DayJob>(jobs: T[], now: number): DayGroup<T>[] {
  const groups = new Map<string, DayGroup<T>>();
  for (const job of jobs) {
    const key = dayKey(job.startedAt);
    const group = groups.get(key) ?? { key, startedAt: job.startedAt, longest: 1, jobs: [] };
    group.jobs.push(job);
    group.longest = Math.max(group.longest, jobDuration(job, now));
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** Bar fill 0 to 1: the duration against the day's longest job, never under 2% so a short job stays visible. */
export function barValue(duration: number, longest: number) {
  return Math.max(0.02, Math.min(1, duration / longest));
}

/** 0 today, 1 yesterday, else the number of days back. */
export function daysAgo(startedAt: number, now: number) {
  const a = new Date(startedAt).setHours(0, 0, 0, 0);
  const b = new Date(now).setHours(0, 0, 0, 0);
  return Math.round((b - a) / 86_400_000);
}
