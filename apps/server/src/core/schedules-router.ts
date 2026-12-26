import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import type { BackupState } from './backup.ts';
import { createLiveHub } from './live.ts';
import { MIN_EVERY_MINUTES, type Scheduler, type SchedulerRecord } from './scheduler.ts';
import { ownerProcedure, protectedProcedure, router } from './trpc.ts';

export const READONLY_BACKUP_SCHEDULE_ID = 'backup-daily-check';
export const FIXED_BACKUP_DESCRIPTION = 'Ogni ora, se manca la copia di oggi';

export type ScheduleListItem = SchedulerRecord & {
  readonly: boolean;
  /** Null when the action is gone, for example with its module. */
  label: string | null;
  description: string | null;
};

export type SchedulableAction = {
  path: string;
  label: string;
};

const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const weekdaysSchema = z.number().int().min(1).max(127).nullable();
const everyMinutesSchema = z.number().int().min(MIN_EVERY_MINUTES);

const createScheduleSchema = z.discriminatedUnion('kind', [
  z.object({
    action: z.string().min(1),
    kind: z.literal('daily'),
    time: timeSchema,
    weekdays: weekdaysSchema.optional(),
    enabled: z.boolean().optional(),
  }),
  z.object({
    action: z.string().min(1),
    kind: z.literal('every'),
    everyMinutes: everyMinutesSchema,
    enabled: z.boolean().optional(),
  }),
]);

const updateScheduleSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['daily', 'every']).optional(),
  time: timeSchema.nullable().optional(),
  weekdays: weekdaysSchema.optional(),
  everyMinutes: everyMinutesSchema.nullable().optional(),
  enabled: z.boolean().optional(),
});

function fixedBackupItem(state?: BackupState): ScheduleListItem {
  const lastRunAt = state?.status === 'ok' ? state.at : null;
  const lastOutcome = state?.status === 'ok' ? 'ok' : state?.status === 'failed' ? 'failed' : null;
  const lastMessage = state?.status === 'failed' ? state.error : null;

  return {
    id: READONLY_BACKUP_SCHEDULE_ID,
    action: 'backup.run',
    kind: 'every',
    time: null,
    weekdays: null,
    everyMinutes: 60,
    enabled: true,
    lastRunAt,
    lastOutcome,
    lastMessage,
    skipReason: null,
    nextRunAt: null,
    readonly: true,
    label: null,
    description: FIXED_BACKUP_DESCRIPTION,
  };
}

export function createSchedulesRouter({
  scheduler,
  listSchedulable,
  labelOf = () => undefined,
  hasAutoBackup = () => false,
  backupState,
}: {
  scheduler: Scheduler;
  listSchedulable: () => Promise<SchedulableAction[]> | SchedulableAction[];
  /** Every action, not only those the owner may schedule: a module can seed one of its own. */
  labelOf?: (path: string) => string | undefined;
  hasAutoBackup?: () => boolean;
  backupState?: () => Promise<BackupState>;
}) {
  function toMutableItem(entry: SchedulerRecord): ScheduleListItem {
    return { ...entry, readonly: false, label: labelOf(entry.action) ?? null, description: null };
  }

  async function readList(): Promise<ScheduleListItem[]> {
    const items = scheduler.list().map(toMutableItem);
    if (hasAutoBackup()) {
      items.push(fixedBackupItem(backupState ? await backupState() : undefined));
    }
    return items;
  }

  const live = createLiveHub(readList, null);
  scheduler.onChange(() => {
    void live.notify();
  });

  return router({
    list: protectedProcedure.query(() => readList()),
    onUpdate: protectedProcedure.subscription(({ signal }) => live.subscribe(signal)),
    actions: protectedProcedure.query(() => listSchedulable()),
    create: ownerProcedure
      .meta({
        label: 'Crea pianificazione',
        description: 'Create a scheduled run for a schedulable action',
        pageOnly: true,
      })
      .input(createScheduleSchema)
      .mutation(async ({ input }) => {
        const allowed = await listSchedulable();
        if (!allowed.some((item) => item.path === input.action)) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Action is not schedulable' });
        }
        return toMutableItem(scheduler.create(input));
      }),
    update: ownerProcedure
      .meta({ label: 'Modifica pianificazione', description: 'Update an existing scheduled run', pageOnly: true })
      .input(updateScheduleSchema)
      .mutation(({ input }) => {
        if (input.id === READONLY_BACKUP_SCHEDULE_ID) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Read-only schedule cannot be modified' });
        }
        return toMutableItem(scheduler.update(input));
      }),
    delete: ownerProcedure
      .meta({ label: 'Elimina pianificazione', description: 'Delete a scheduled run', pageOnly: true })
      .input(z.object({ id: z.string().min(1) }))
      .mutation(({ input }) => {
        if (input.id === READONLY_BACKUP_SCHEDULE_ID) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Read-only schedule cannot be deleted' });
        }
        return scheduler.remove(input.id);
      }),
    runNow: ownerProcedure
      .meta({ label: 'Esegui pianificazione', description: 'Run a scheduled action immediately', pageOnly: true })
      .input(z.object({ id: z.string().min(1) }))
      .mutation(({ input }) => {
        if (input.id === READONLY_BACKUP_SCHEDULE_ID) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Read-only schedule cannot be run manually here' });
        }
        return scheduler.runNow(input.id);
      }),
  });
}
