/* oxlint-disable no-underscore-dangle -- tRPC exposes registered procedures through _def.procedures. */
import { callTRPCProcedure, TRPCError, type AnyProcedure, type AnyRouter } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../db/index.ts';
import { jobSchedules } from '../db/schema.ts';
import type { ModuleStates } from './module-states.ts';
import { errorReason, receivedError } from './errors.ts';
import type { Context } from './trpc.ts';

export type ScheduleKind = 'daily' | 'every';
export type ScheduleOutcome = 'ok' | 'failed' | 'skipped';
export type SkipReason = 'pc_off' | 'module_off' | 'unavailable';
export type ScheduleRow = typeof jobSchedules.$inferSelect;

export type ScheduleTarget = {
  kind: ScheduleKind;
  time: string | null;
  // Bitmask matching Date.getDay(): bit 0 = Sunday .. bit 6 = Saturday; null means every day.
  weekdays: number | null;
  everyMinutes: number | null;
  enabled: boolean;
  lastRunAt: Date | number | null;
};

export type SchedulerRecord = {
  id: string;
  action: string;
  kind: ScheduleKind;
  time: string | null;
  weekdays: number | null;
  everyMinutes: number | null;
  enabled: boolean;
  lastRunAt: number | null;
  lastOutcome: ScheduleOutcome | null;
  lastMessage: string | null;
  skipReason: SkipReason | null;
  nextRunAt: number | null;
};

export type CreateScheduleInput = {
  action: string;
  kind: ScheduleKind;
  time?: string | null;
  weekdays?: number | null;
  everyMinutes?: number | null;
  enabled?: boolean;
};

export type UpdateScheduleInput = {
  id: string;
  kind?: ScheduleKind;
  time?: string | null;
  weekdays?: number | null;
  everyMinutes?: number | null;
  enabled?: boolean;
};

export type SeedScheduleSpec =
  | { kind: 'daily'; time: string; weekdays?: number | null; enabled?: boolean }
  | { kind: 'every'; minutes: number; enabled?: boolean };

export type SchedulerDeps = {
  db: Db;
  invoke: (action: string) => Promise<unknown>;
  log: Pick<FastifyBaseLogger, 'warn' | 'error'>;
  now?: () => number;
};

export const MIN_EVERY_MINUTES = 15;
export const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
const STARTUP_GRACE_MS = 30_000;
const MAX_TIMER_DELAY_MS = 60 * 60 * 1000;

function toMs(value: Date | number | null): number | null {
  if (value === null) return null;
  return typeof value === 'number' ? value : value.getTime();
}

export function parseDailyTime(time: string | null): { hour: number; minute: number } | null {
  if (!time) return null;
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function dailySlotForOffset(
  baseLocal: Date,
  dayOffset: number,
  hour: number,
  minute: number,
  weekdays: number | null,
): number | null {
  const slotDate = new Date(
    baseLocal.getFullYear(),
    baseLocal.getMonth(),
    baseLocal.getDate() + dayOffset,
    hour,
    minute,
    0,
    0,
  );
  if (weekdays !== null && (weekdays & (1 << slotDate.getDay())) === 0) return null;
  return slotDate.getTime();
}

function firstEveryDue(everyMinutes: number, anchorMs: number): number {
  return anchorMs + Math.min(everyMinutes, 1) * 60_000;
}

export function nextRun(schedule: ScheduleTarget, now: Date | number, anchorMs?: number): number | null {
  if (!schedule.enabled) return null;
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const lastMs = toMs(schedule.lastRunAt);

  if (schedule.kind === 'every') {
    if (schedule.everyMinutes === null || schedule.everyMinutes < MIN_EVERY_MINUTES) return null;
    if (lastMs === null) {
      return anchorMs !== undefined ? Math.max(nowMs, firstEveryDue(schedule.everyMinutes, anchorMs)) : nowMs;
    }
    return Math.max(nowMs, lastMs + schedule.everyMinutes * 60_000);
  }

  const parsed = parseDailyTime(schedule.time);
  if (!parsed || schedule.weekdays === 0) return null;

  const baseLocal = new Date(nowMs);
  for (let dayOffset = 0; dayOffset <= 8; dayOffset++) {
    const slot = dailySlotForOffset(baseLocal, dayOffset, parsed.hour, parsed.minute, schedule.weekdays);
    if (slot === null) continue;
    // Checking `lastMs < slot` prevents firing twice on the same DST fall-back day or at the exact boundary.
    if (slot >= nowMs && (lastMs === null || lastMs < slot)) return slot;
  }
  return null;
}

export function latestDailySlotAtOrBefore(schedule: ScheduleTarget, now: Date | number): number | null {
  if (!schedule.enabled || schedule.kind !== 'daily') return null;
  const parsed = parseDailyTime(schedule.time);
  if (!parsed || schedule.weekdays === 0) return null;

  const nowMs = typeof now === 'number' ? now : now.getTime();
  const baseLocal = new Date(nowMs);
  for (let dayOffset = 0; dayOffset >= -8; dayOffset--) {
    const slot = dailySlotForOffset(baseLocal, dayOffset, parsed.hour, parsed.minute, schedule.weekdays);
    if (slot !== null && slot <= nowMs) return slot;
  }
  return null;
}

export function missedDailyRun(
  schedule: ScheduleTarget,
  now: Date | number,
  windowMs = TWELVE_HOURS_MS,
): number | null {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const slot = latestDailySlotAtOrBefore(schedule, nowMs);
  if (slot === null) return null;
  if (nowMs - slot >= windowMs) return null;
  const lastMs = toMs(schedule.lastRunAt);
  if (lastMs !== null && lastMs >= slot) return null;
  return slot;
}

function normalizeSpec(spec: {
  kind: ScheduleKind;
  time?: string | null;
  weekdays?: number | null;
  everyMinutes?: number | null;
}) {
  if (spec.kind === 'daily') {
    if (!parseDailyTime(spec.time ?? null)) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Daily schedule requires time in HH:MM format' });
    }
    if (spec.weekdays !== undefined && spec.weekdays !== null && (spec.weekdays < 1 || spec.weekdays > 127)) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Weekdays bitmask must be between 1 and 127' });
    }
    return {
      kind: 'daily' as const,
      time: spec.time ?? null,
      weekdays: spec.weekdays ?? null,
      everyMinutes: null,
    };
  }
  const minutes = spec.everyMinutes ?? null;
  if (minutes === null || !Number.isInteger(minutes) || minutes < MIN_EVERY_MINUTES) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Interval schedule requires everyMinutes >= ${MIN_EVERY_MINUTES}`,
    });
  }
  return {
    kind: 'every' as const,
    time: null,
    weekdays: null,
    everyMinutes: minutes,
  };
}

/**
 * Maps known fixed PRECONDITION_FAILED skip messages into closed UI reasons.
 * Unknown messages and failed runs are never exposed verbatim because lastMessage can contain private details.
 */
export function classifySkipReason(lastOutcome: string | null, lastMessage: string | null): SkipReason | null {
  if (lastOutcome !== 'skipped' || !lastMessage) return null;
  if (errorReason(receivedError('PRECONDITION_FAILED', lastMessage)) === 'peer_offline') return 'pc_off';
  if (lastMessage === 'Module is off') return 'module_off';
  if (lastMessage === 'Action unavailable') return 'unavailable';
  return null;
}

function toRecord(row: ScheduleRow, nowMs: number, anchorMs?: number): SchedulerRecord {
  return {
    id: row.id,
    action: row.action,
    kind: row.kind,
    time: row.time,
    weekdays: row.weekdays,
    everyMinutes: row.everyMinutes,
    enabled: row.enabled,
    lastRunAt: row.lastRunAt ? row.lastRunAt.getTime() : null,
    lastOutcome: row.lastOutcome,
    lastMessage: row.lastMessage,
    skipReason: classifySkipReason(row.lastOutcome, row.lastMessage),
    nextRunAt: nextRun(row, nowMs, anchorMs),
  };
}

function isRowDueOnTick(row: ScheduleRow, nowMs: number, anchorMs: number): boolean {
  if (!row.enabled) return false;
  if (row.kind === 'every') {
    if (row.everyMinutes === null || row.everyMinutes < MIN_EVERY_MINUTES) return false;
    if (row.lastRunAt === null) return firstEveryDue(row.everyMinutes, anchorMs) <= nowMs;
    return row.lastRunAt.getTime() + row.everyMinutes * 60_000 <= nowMs;
  }
  const slot = latestDailySlotAtOrBefore(row, nowMs);
  if (slot === null) return false;
  if (slot < anchorMs) return false;
  return row.lastRunAt === null || row.lastRunAt.getTime() < slot;
}

export function createScheduler({ db, invoke, log, now = () => Date.now() }: SchedulerDeps) {
  const inFlight = new Set<string>();
  const runningPromises = new Set<Promise<void>>();
  const seenSince = new Map<string, number>();
  const listeners = new Set<() => void>();
  let timer: NodeJS.Timeout | undefined;
  let startupTimer: NodeJS.Timeout | undefined;
  let started = false;
  let ready = false;
  let startedAt = 0;
  let closed = false;

  function notify() {
    for (const listener of listeners) listener();
  }

  function clearTimer() {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
  }

  function allRows(): ScheduleRow[] {
    return db.select().from(jobSchedules).all();
  }

  function executeRow(row: ScheduleRow): Promise<{ outcome: ScheduleOutcome; message: string | null }> | null {
    if (closed || inFlight.has(row.id)) return null;
    inFlight.add(row.id);

    const runPromise = (async () => {
      let outcome: ScheduleOutcome = 'ok';
      let message: string | null = null;
      try {
        await invoke(row.action);
      } catch (error) {
        if (error instanceof TRPCError && error.code === 'PRECONDITION_FAILED') {
          outcome = 'skipped';
          message = error.message || 'Precondition failed';
          log.warn({ action: row.action, scheduleId: row.id }, 'Scheduled action skipped');
        } else {
          outcome = 'failed';
          message = error instanceof Error ? error.message : String(error);
          log.error({ action: row.action, scheduleId: row.id }, 'Scheduled action failed');
        }
      } finally {
        const finishedAt = new Date(now());
        inFlight.delete(row.id);
        if (!closed) {
          db.update(jobSchedules)
            .set({ lastRunAt: finishedAt, lastOutcome: outcome, lastMessage: message })
            .where(eq(jobSchedules.id, row.id))
            .run();
          seenSince.set(row.id, finishedAt.getTime());
          notify();
          arm();
        }
      }
      return { outcome, message };
    })();

    const tracked = runPromise.then(() => undefined);
    runningPromises.add(tracked);
    void tracked.finally(() => {
      runningPromises.delete(tracked);
    });

    return runPromise;
  }

  function onTick() {
    timer = undefined;
    if (closed || !started) return;
    const nowMs = now();
    for (const row of allRows()) {
      if (inFlight.has(row.id)) continue;
      const anchorMs = seenSince.get(row.id) ?? startedAt;
      if (isRowDueOnTick(row, nowMs, anchorMs)) {
        void executeRow(row);
      }
    }
    arm();
  }

  function rowAnchor(id: string): number | undefined {
    return seenSince.get(id) ?? (started ? startedAt : undefined);
  }

  function arm() {
    clearTimer();
    if (closed || !started || !ready) return;
    const nowMs = now();
    let nearest: number | null = null;
    for (const row of allRows()) {
      if (!row.enabled || inFlight.has(row.id)) continue;
      const due = nextRun(row, nowMs, seenSince.get(row.id) ?? startedAt);
      if (due === null) continue;
      if (nearest === null || due < nearest) nearest = due;
    }
    if (nearest === null) return;
    const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, nearest - nowMs));
    timer = setTimeout(onTick, delay);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function list(): SchedulerRecord[] {
    const nowMs = now();
    return allRows().map((row) => toRecord(row, nowMs, rowAnchor(row.id)));
  }

  function create(input: CreateScheduleInput): SchedulerRecord {
    const normalized = normalizeSpec(input);
    const id = randomUUID();
    const nowMs = now();
    db.insert(jobSchedules)
      .values({
        id,
        action: input.action,
        kind: normalized.kind,
        time: normalized.time,
        weekdays: normalized.weekdays,
        everyMinutes: normalized.everyMinutes,
        enabled: input.enabled ?? true,
        lastRunAt: null,
        lastOutcome: null,
        lastMessage: null,
      })
      .run();
    seenSince.set(id, nowMs);
    notify();
    arm();
    const row = db.select().from(jobSchedules).where(eq(jobSchedules.id, id)).get();
    if (!row) throw new Error('Inserted schedule missing');
    return toRecord(row, nowMs, rowAnchor(row.id));
  }

  function update(input: UpdateScheduleInput): SchedulerRecord {
    const existing = db.select().from(jobSchedules).where(eq(jobSchedules.id, input.id)).get();
    if (!existing) throw new TRPCError({ code: 'NOT_FOUND', message: 'Schedule not found' });
    const kind = input.kind ?? existing.kind;
    const normalized = normalizeSpec({
      kind,
      time: input.time !== undefined ? input.time : existing.time,
      weekdays: input.weekdays !== undefined ? input.weekdays : existing.weekdays,
      everyMinutes: input.everyMinutes !== undefined ? input.everyMinutes : existing.everyMinutes,
    });
    const nowMs = now();
    db.update(jobSchedules)
      .set({
        kind: normalized.kind,
        time: normalized.time,
        weekdays: normalized.weekdays,
        everyMinutes: normalized.everyMinutes,
        enabled: input.enabled ?? existing.enabled,
      })
      .where(eq(jobSchedules.id, input.id))
      .run();
    seenSince.set(input.id, nowMs);
    notify();
    arm();
    const updated = db.select().from(jobSchedules).where(eq(jobSchedules.id, input.id)).get();
    if (!updated) throw new TRPCError({ code: 'NOT_FOUND', message: 'Schedule not found' });
    return toRecord(updated, nowMs, rowAnchor(updated.id));
  }

  function remove(id: string): { deleted: boolean } {
    const existing = db.select().from(jobSchedules).where(eq(jobSchedules.id, id)).get();
    if (!existing) throw new TRPCError({ code: 'NOT_FOUND', message: 'Schedule not found' });
    db.delete(jobSchedules).where(eq(jobSchedules.id, id)).run();
    seenSince.delete(id);
    notify();
    arm();
    return { deleted: true };
  }

  function seed(action: string, spec: SeedScheduleSpec): void {
    const existing = db.select({ id: jobSchedules.id }).from(jobSchedules).where(eq(jobSchedules.action, action)).get();
    if (existing) return;
    const normalized = normalizeSpec({
      kind: spec.kind,
      time: spec.kind === 'daily' ? spec.time : null,
      weekdays: spec.kind === 'daily' ? (spec.weekdays ?? null) : null,
      everyMinutes: spec.kind === 'every' ? spec.minutes : null,
    });
    const id = randomUUID();
    const nowMs = now();
    db.insert(jobSchedules)
      .values({
        id,
        action,
        kind: normalized.kind,
        time: normalized.time,
        weekdays: normalized.weekdays,
        everyMinutes: normalized.everyMinutes,
        enabled: spec.enabled ?? true,
        lastRunAt: null,
        lastOutcome: null,
        lastMessage: null,
      })
      .run();
    if (started) seenSince.set(id, nowMs);
    notify();
    if (started) arm();
  }

  async function runNow(id: string) {
    const row = db.select().from(jobSchedules).where(eq(jobSchedules.id, id)).get();
    if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Schedule not found' });
    const pending = executeRow(row);
    if (!pending) return { started: false, skipped: true as const };
    const result = await pending;
    return { started: true, skipped: false as const, ...result };
  }

  function start(): void {
    if (closed || started) return;
    started = true;
    startedAt = now();
    for (const row of allRows()) seenSince.set(row.id, startedAt);
    // Boot is busy (modules starting, node link dialing): catch-up and due runs wait a short grace, as the old mail timer did.
    startupTimer = setTimeout(catchUp, STARTUP_GRACE_MS);
    if (typeof startupTimer.unref === 'function') startupTimer.unref();
  }

  function catchUp(): void {
    startupTimer = undefined;
    if (closed) return;
    ready = true;
    // Evaluated at the end of the grace so a daily slot falling inside it is not lost.
    const nowMs = now();
    for (const row of allRows()) {
      if (!seenSince.has(row.id)) seenSince.set(row.id, startedAt);
      if (!row.enabled || inFlight.has(row.id)) continue;
      const anchorMs = seenSince.get(row.id) ?? startedAt;
      const shouldCatchUp =
        row.kind === 'daily'
          ? missedDailyRun(row, nowMs, TWELVE_HOURS_MS) !== null
          : row.everyMinutes !== null &&
            row.everyMinutes >= MIN_EVERY_MINUTES &&
            (row.lastRunAt === null
              ? firstEveryDue(row.everyMinutes, anchorMs) <= nowMs
              : row.lastRunAt.getTime() + row.everyMinutes * 60_000 <= nowMs);
      if (shouldCatchUp) void executeRow(row);
    }
    arm();
  }

  async function flush(): Promise<void> {
    while (runningPromises.size > 0) {
      await Promise.allSettled(runningPromises);
    }
  }

  function onChange(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  async function close(): Promise<void> {
    closed = true;
    clearTimer();
    if (startupTimer) clearTimeout(startupTimer);
    await flush();
    listeners.clear();
  }

  return {
    list,
    create,
    update,
    remove,
    seed,
    runNow,
    start,
    flush,
    onChange,
    close,
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;

function isProcedure(value: unknown): value is AnyProcedure {
  return typeof value === 'function' && '_def' in value;
}

export async function invokeScheduledAction(
  router: AnyRouter,
  baseContext: Context,
  action: string,
  states?: ModuleStates,
  input?: unknown,
): Promise<unknown> {
  const moduleName = action.split('.')[0] ?? '';
  if (states?.get(moduleName)?.status === 'off') {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Module is off' });
  }
  return callActionAt(
    router,
    { ...baseContext, client: { kind: 'loopback' }, remoteAddress: '127.0.0.1' },
    action,
    input,
  );
}

/** Calls a registry procedure by path through its middleware chain with the given context. */
export async function callActionAt(router: AnyRouter, ctx: Context, action: string, input?: unknown): Promise<unknown> {
  const procedure: unknown = router._def.procedures[action];
  if (!isProcedure(procedure)) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Action unavailable' });
  }
  const kind = procedure._def.type;
  if (kind !== 'mutation' && kind !== 'query') {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Action must be a query or mutation' });
  }
  return callTRPCProcedure({
    router,
    path: action,
    type: kind,
    ctx,
    getRawInput: async () => input,
    signal: undefined,
    batchIndex: 0,
  });
}
