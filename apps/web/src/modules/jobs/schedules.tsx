import { PlusIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import type { inferRouterOutputs } from '@trpc/server';
import { useSubscription } from '@trpc/tanstack-react-query';
import type { AppRouter } from '@hub/server';
import { useState } from 'react';
import { Panel } from '../../components/panel.tsx';
import { PhoneDetail } from '../../components/phone-detail.tsx';
import { RegistryButton } from '../../components/registry-button.tsx';
import { StatusDot, type StatusTone } from '../../components/status-dot.tsx';
import { ActionButton } from '../../components/ui/action-button.tsx';
import { Badge } from '../../components/ui/badge.tsx';
import { ButtonGroup } from '../../components/ui/button-group.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import { EmptyState } from '../../components/ui/empty-state.tsx';
import { Input } from '../../components/ui/input.tsx';
import { LoadingSkeleton } from '../../components/ui/loading-skeleton.tsx';
import { PillSelect } from '../../components/ui/pill-select.tsx';
import { StepperInput } from '../../components/ui/stepper-input.tsx';
import { Switch } from '../../components/ui/switch.tsx';
import { toast } from '../../components/ui/toast-stack.tsx';
import { TogglePills } from '../../components/ui/toggle-pills.tsx';
import { createDraftStore, useDraft } from '../../lib/drafts.ts';
import { useTRPC } from '../../lib/trpc.ts';
import { useNarrow } from '../../lib/use-narrow.ts';
import { useNow } from '../../lib/use-now.ts';
import { m } from '../../paraglide/messages.js';
import { moduleLabel } from '../../settings/module-label.ts';
import { useFieldDraft, type Kept } from '../calendar/field-draft.ts';
import {
  DEFAULT_DAILY_TIME,
  DEFAULT_EVERY_MINUTES,
  MIN_EVERY_MINUTES,
  WEEKDAY_ORDER,
  actionModuleName,
  activeWeekdaysInOrder,
  capitalize,
  hasWeekday,
  isValidTime,
  joinWeekdayAbbreviations,
  lastRunWhenParts,
  nextRunParts,
  outcomeTone,
  weekdayMask,
  type LastRunWhen,
} from './schedule-format.ts';

type ScheduleItem = inferRouterOutputs<AppRouter>['schedules']['list'][number];
type SkipReason = NonNullable<ScheduleItem['skipReason']>;
type ActionOption = inferRouterOutputs<AppRouter>['schedules']['actions'][number];
type Mode = { type: 'selected'; id: string } | { type: 'new' } | null;

const WEEKDAY_FULL_MESSAGES: Record<number, () => string> = {
  0: m.schedules_day_sun_full,
  1: m.schedules_day_mon_full,
  2: m.schedules_day_tue_full,
  3: m.schedules_day_wed_full,
  4: m.schedules_day_thu_full,
  5: m.schedules_day_fri_full,
  6: m.schedules_day_sat_full,
};

function weekdayShortMap(): Record<number, string> {
  return {
    0: m.schedules_day_sun_full().slice(0, 3),
    1: m.schedules_day_mon_full().slice(0, 3),
    2: m.schedules_day_tue_full().slice(0, 3),
    3: m.schedules_day_wed_full().slice(0, 3),
    4: m.schedules_day_thu_full().slice(0, 3),
    5: m.schedules_day_fri_full().slice(0, 3),
    6: m.schedules_day_sat_full().slice(0, 3),
  };
}

function skipReasonMessage(reason: SkipReason): string {
  if (reason === 'pc_off') return m.schedules_skip_pc_off();
  if (reason === 'module_off') return m.schedules_skip_module_off();
  return m.schedules_skip_unavailable();
}

function formatWhenText(when: LastRunWhen): string {
  if (when.kind === 'today') return m.schedules_when_today({ time: when.time });
  if (when.kind === 'yesterday') return m.schedules_when_yesterday({ time: when.time });
  if (when.kind === 'weekday') {
    const day = WEEKDAY_FULL_MESSAGES[when.jsDay]?.().toLowerCase() ?? '';
    return m.schedules_when_date({ date: day, time: when.time });
  }
  return m.schedules_when_date({ date: when.date, time: when.time });
}

function formatNextRun(item: ScheduleItem, now: number): string | null {
  if (!item.enabled || item.readonly) return null;
  const parts = nextRunParts(item.nextRunAt, now);
  if (!parts) return null;
  if (parts.kind === 'today') return m.schedules_next_today({ time: parts.time });
  if (parts.kind === 'tomorrow') return m.schedules_next_tomorrow({ time: parts.time });
  if (parts.kind === 'weekday') {
    const day = WEEKDAY_FULL_MESSAGES[parts.jsDay]?.() ?? '';
    return m.schedules_next_day({ day, time: parts.time });
  }
  return m.schedules_next_day({ day: capitalize(parts.date), time: parts.time });
}

function formatSummary(item: ScheduleItem): string {
  if (item.description) return item.description;
  if (item.kind === 'every') {
    return m.schedules_every_summary({ minutes: item.everyMinutes ?? DEFAULT_EVERY_MINUTES });
  }
  const time = item.time ?? DEFAULT_DAILY_TIME;
  const days = activeWeekdaysInOrder(item.weekdays);
  if (days.length === 0) return m.schedules_daily_all_summary({ time });
  return m.schedules_daily_days_summary({ days: joinWeekdayAbbreviations(days, weekdayShortMap()), time });
}

function formatRowOutcome(item: ScheduleItem, now: number): { danger: boolean; text: string } | null {
  if (item.lastOutcome === 'failed') {
    return { danger: true, text: m.schedules_outcome_failed_short() };
  }
  if (item.lastOutcome === 'skipped') {
    const reason = item.skipReason;
    const text = reason
      ? m.schedules_outcome_skipped_reason({ reason: skipReasonMessage(reason) })
      : m.schedules_outcome_skipped_short();
    return { danger: false, text };
  }
  if (item.lastOutcome === 'ok') {
    const when = lastRunWhenParts(item.lastRunAt, now);
    if (!when) return null;
    return { danger: false, text: m.schedules_outcome_ok_short({ when: capitalize(formatWhenText(when)) }) };
  }
  return null;
}

function formatEditorOutcome(item: ScheduleItem, now: number): { danger: boolean; text: string } | null {
  if (!item.lastOutcome) return null;
  const when = lastRunWhenParts(item.lastRunAt, now);
  if (!when) return null;
  const whenText = formatWhenText(when);
  if (item.lastOutcome === 'failed') {
    return { danger: true, text: m.schedules_last_failed({ when: whenText }) };
  }
  if (item.lastOutcome === 'skipped') {
    const reason = item.skipReason;
    const text = reason
      ? m.schedules_last_skipped_reason({ when: whenText, reason: skipReasonMessage(reason) })
      : m.schedules_last_skipped({ when: whenText });
    return { danger: false, text };
  }
  if (item.lastOutcome === 'ok') {
    return { danger: false, text: m.schedules_last_ok({ when: whenText }) };
  }
  return null;
}

function resolveActionLabel(item: ScheduleItem): string {
  return item.readonly ? m.schedules_backup_label() : (item.label ?? item.action);
}

function handleMutationError(error: unknown) {
  if (error instanceof TRPCClientError && String(error.data?.code) === 'FORBIDDEN') {
    toast.error(m.schedules_error_forbidden());
    return;
  }
  toast.error(m.schedules_error_generic());
}

function ScheduleRow({
  item,
  label,
  selected,
  first,
  now,
  onSelect,
}: {
  item: ScheduleItem;
  label: string;
  selected: boolean;
  first: boolean;
  now: number;
  onSelect: () => void;
}) {
  const tone: StatusTone = outcomeTone(item.lastOutcome, item.enabled);
  const nextRun = formatNextRun(item, now);
  const summary = formatSummary(item);
  const outcome = formatRowOutcome(item, now);

  return (
    <li className={first ? undefined : 'border-t border-dashed border-border'}>
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className={`flex w-full cursor-pointer flex-col gap-xs rounded-md px-md py-sm text-left transition-colors ${
          selected ? 'bg-muted' : 'hover:bg-muted/50'
        }`}
      >
        <span className="flex items-center gap-sm">
          <StatusDot tone={tone} size="md" />
          <span className="min-w-0 flex-1 text-label md:truncate">{label}</span>
          {item.readonly ? (
            <Badge size="sm" tone="neutral">
              {m.schedules_fixed_badge()}
            </Badge>
          ) : !item.enabled ? (
            <Badge size="sm" tone="neutral">
              {m.schedules_disabled_badge()}
            </Badge>
          ) : nextRun ? (
            <span className="shrink-0 text-caption text-muted-foreground tabular-nums">{nextRun}</span>
          ) : null}
        </span>
        <span className="flex items-center gap-sm text-caption text-muted-foreground max-md:flex-col max-md:items-start max-md:gap-3xs">
          <span className="min-w-0 flex-1 md:truncate">{summary}</span>
          {outcome ? (
            <span className={outcome.danger ? 'shrink-0 text-danger' : 'shrink-0 text-muted-foreground'}>
              {outcome.text}
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

function ScheduleWhenFields({
  kind,
  onKindChange,
  time,
  onTimeChange,
  timeError,
  weekdays,
  onWeekdaysChange,
  everyMinutes,
  onEveryMinutesChange,
}: {
  kind: 'daily' | 'every';
  onKindChange: (kind: 'daily' | 'every') => void;
  time: string;
  onTimeChange: (value: string) => void;
  timeError: string | undefined;
  weekdays: number | null;
  onWeekdaysChange: (value: number | null) => void;
  everyMinutes: number;
  onEveryMinutesChange: (value: number) => void;
}) {
  const shortDays = weekdayShortMap();
  const hasSpecificDays = activeWeekdaysInOrder(weekdays).length > 0;

  return (
    <>
      <ButtonGroup
        label={m.schedules_repeat_label()}
        className="self-start"
        items={[
          {
            id: 'daily',
            label: m.schedules_kind_daily(),
            active: kind === 'daily',
            onClick: () => onKindChange('daily'),
          },
          {
            id: 'every',
            label: m.schedules_kind_every(),
            active: kind === 'every',
            onClick: () => onKindChange('every'),
          },
        ]}
      />

      {kind === 'daily' ? (
        <div className="flex flex-col gap-md">
          <Input
            label={m.schedules_time_label()}
            value={time}
            onValueChange={onTimeChange}
            inputMode="numeric"
            error={timeError}
          />
          <div className="flex flex-col">
            <span className="px-sm pb-2xs text-label">{m.schedules_days_label()}</span>
            <TogglePills
              label={m.schedules_days_label()}
              fill
              options={WEEKDAY_ORDER.map((jsDay) => ({
                id: jsDay,
                name: WEEKDAY_FULL_MESSAGES[jsDay]?.() ?? '',
                label: shortDays[jsDay] ?? '',
              }))}
              value={WEEKDAY_ORDER.filter((jsDay) => hasWeekday(weekdays, jsDay))}
              onValueChange={(next) => onWeekdaysChange(weekdayMask(next))}
            />
            {hasSpecificDays ? null : (
              <p className="px-sm pt-2xs text-caption text-muted-foreground">{m.schedules_days_all_hint()}</p>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col">
          <span className="px-sm pb-2xs text-label">{m.schedules_every_label()}</span>
          <StepperInput
            value={everyMinutes}
            onValueChange={(next) => onEveryMinutesChange(Math.max(MIN_EVERY_MINUTES, next))}
            label={m.schedules_every_label()}
            decreaseLabel={m.schedules_every_decrease()}
            increaseLabel={m.schedules_every_increase()}
            min={MIN_EVERY_MINUTES}
            step={5}
          />
          <p className="px-sm pt-2xs text-caption text-muted-foreground">{m.schedules_every_hint()}</p>
        </div>
      )}
    </>
  );
}

type NewDraft = {
  action: string;
  kind: 'daily' | 'every';
  time: string;
  weekdays: number | null;
  everyMinutes: number;
};
const EMPTY_DRAFT: NewDraft = {
  action: '',
  kind: 'every',
  time: DEFAULT_DAILY_TIME,
  weekdays: null,
  everyMinutes: DEFAULT_EVERY_MINUTES,
};
const newDrafts = createDraftStore<NewDraft>();

function NewScheduleForm({
  actions,
  onCreate,
}: {
  actions: ActionOption[];
  onCreate: (
    input:
      | { action: string; kind: 'daily'; time: string; weekdays?: number | null }
      | { action: string; kind: 'every'; everyMinutes: number },
  ) => Promise<void>;
}) {
  const draft = useDraft(newDrafts, 'new', EMPTY_DRAFT);
  const { action, kind, time, weekdays, everyMinutes } = draft.value;
  const change = (next: Partial<NewDraft>) => draft.set({ ...draft.value, ...next });
  const [timeError, setTimeError] = useState<string | undefined>(undefined);

  const effectiveAction = actions.some((option) => option.path === action) ? action : (actions[0]?.path ?? '');

  async function submit() {
    if (!effectiveAction) return;
    if (kind === 'daily') {
      if (!isValidTime(time)) {
        setTimeError(m.schedules_time_invalid());
        return;
      }
      await onCreate({ action: effectiveAction, kind: 'daily', time, weekdays });
    } else await onCreate({ action: effectiveAction, kind: 'every', everyMinutes });
    draft.clear();
  }

  return (
    <div className="flex max-w-dialog-lg flex-col gap-lg">
      <div className="flex flex-col">
        <span className="px-sm pb-2xs text-label">{m.schedules_action_label()}</span>
        <PillSelect
          label={m.schedules_action_label()}
          placeholder={m.schedules_action_placeholder()}
          value={effectiveAction}
          onValueChange={(next) => change({ action: next })}
          options={actions.map((option) => ({ value: option.path, label: option.label }))}
          size="md"
          block
        />
      </div>

      <ScheduleWhenFields
        kind={kind}
        onKindChange={(next) => change({ kind: next })}
        time={time}
        onTimeChange={(next) => {
          change({ time: next });
          setTimeError(undefined);
        }}
        timeError={timeError}
        weekdays={weekdays}
        onWeekdaysChange={(next) => change({ weekdays: next })}
        everyMinutes={everyMinutes}
        onEveryMinutesChange={(next) => change({ everyMinutes: next })}
      />

      <div className="flex flex-wrap items-center gap-sm">
        <RegistryButton label={m.schedules_create()} action={submit} disabled={!effectiveAction} />
      </div>
    </div>
  );
}

function ReadonlySchedulePanel({ item, label, now }: { item: ScheduleItem; label: string; now: number }) {
  const outcome = formatEditorOutcome(item, now);

  return (
    <Panel title={label} subtitle={moduleLabel(actionModuleName(item.action))} className="min-h-0 overflow-y-auto">
      <div className="flex max-w-dialog-lg flex-col gap-lg">
        <p className="text-body">{formatSummary(item)}</p>
        <p className="text-label text-muted-foreground">{m.schedules_fixed_note()}</p>
        {outcome ? (
          <p className={outcome.danger ? 'text-label text-danger' : 'text-label text-muted-foreground'}>
            {outcome.text}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}

type EditFields = Pick<NewDraft, 'kind' | 'time' | 'weekdays' | 'everyMinutes'> & { enabled: boolean };
// One per schedule: an edit waits through Back and a look at another row.
const editDrafts = createDraftStore<Kept<EditFields>>();

function EditSchedulePanel({
  item,
  label,
  now,
  onSave,
  onRunNow,
  onDelete,
}: {
  item: ScheduleItem;
  label: string;
  now: number;
  onSave: (input: {
    id: string;
    kind: 'daily' | 'every';
    time: string | null;
    weekdays: number | null;
    everyMinutes: number | null;
    enabled: boolean;
  }) => Promise<void>;
  onRunNow: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}) {
  const form = useFieldDraft<EditFields>(editDrafts, item.id, {
    kind: item.kind,
    time: item.time ?? DEFAULT_DAILY_TIME,
    weekdays: item.weekdays,
    everyMinutes: item.everyMinutes ?? DEFAULT_EVERY_MINUTES,
    enabled: item.enabled,
  });
  const { kind, time, weekdays, everyMinutes, enabled } = form.fields;
  const [timeError, setTimeError] = useState<string | undefined>(undefined);

  const outcome = formatEditorOutcome(item, now);

  async function submitSave() {
    if (kind === 'daily') {
      if (!isValidTime(time)) {
        setTimeError(m.schedules_time_invalid());
        return;
      }
      await onSave({
        id: item.id,
        kind: 'daily',
        time,
        weekdays,
        everyMinutes: null,
        enabled,
      });
      form.clear();
      return;
    }
    await onSave({
      id: item.id,
      kind: 'every',
      time: null,
      weekdays: null,
      everyMinutes,
      enabled,
    });
    form.clear();
  }

  return (
    <Panel title={label} subtitle={moduleLabel(actionModuleName(item.action))} className="min-h-0 overflow-y-auto">
      <div className="flex max-w-dialog-lg flex-col gap-lg">
        <ScheduleWhenFields
          kind={kind}
          onKindChange={(next) => form.change({ kind: next })}
          time={time}
          onTimeChange={(next) => {
            form.change({ time: next });
            setTimeError(undefined);
          }}
          timeError={timeError}
          weekdays={weekdays}
          onWeekdaysChange={(next) => form.change({ weekdays: next })}
          everyMinutes={everyMinutes}
          onEveryMinutesChange={(next) => form.change({ everyMinutes: next })}
        />

        <Switch
          label={m.schedules_enabled_label()}
          checked={enabled}
          onCheckedChange={(next) => form.change({ enabled: next })}
        />

        {outcome ? (
          <p className={outcome.danger ? 'text-label text-danger' : 'text-label text-muted-foreground'}>
            {outcome.text}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-sm">
          <RegistryButton label={m.schedules_save()} action={submitSave} />
          <RegistryButton secondary label={m.schedules_run_now()} action={() => onRunNow(item.id)} />
          <RegistryButton ghost label={m.schedules_delete()} action={() => onDelete(item.id)} />
        </div>
      </div>
    </Panel>
  );
}

export function SchedulesPage() {
  const trpc = useTRPC();
  const now = useNow(null);
  const narrow = useNarrow();
  const [mode, setMode] = useState<Mode>(null);

  const schedulesSub = useSubscription(trpc.schedules.onUpdate.subscriptionOptions());
  const actionsQuery = useQuery(trpc.schedules.actions.queryOptions());

  const createMutation = useMutation({
    ...trpc.schedules.create.mutationOptions(),
    onError: handleMutationError,
  });
  const updateMutation = useMutation({
    ...trpc.schedules.update.mutationOptions(),
    onError: handleMutationError,
  });
  const deleteMutation = useMutation({
    ...trpc.schedules.delete.mutationOptions(),
    onError: handleMutationError,
  });
  const runNowMutation = useMutation({
    ...trpc.schedules.runNow.mutationOptions(),
    onError: handleMutationError,
  });

  if (schedulesSub.data === undefined) {
    return <LoadingSkeleton label={m.tile_loading()} rows={4} />;
  }

  const items = schedulesSub.data;
  const actions = actionsQuery.data ?? [];
  const isCreating = mode?.type === 'new';

  const newForm = (
    <NewScheduleForm
      actions={actions}
      onCreate={async (input) => {
        const created = await createMutation.mutateAsync(input);
        setMode({ type: 'selected', id: created.id });
      }}
    />
  );
  const drawer = narrow && (
    <Dialog
      open={isCreating}
      onOpenChange={(next) => {
        if (!next) setMode(null);
      }}
      title={m.schedules_new_title()}
      description={m.schedules_new_subtitle()}
    >
      {newForm}
    </Dialog>
  );

  if (items.length === 0 && (narrow || !isCreating)) {
    return (
      <section aria-label={m.schedules_title()} className="flex min-h-0 flex-1 items-center justify-center pb-xl">
        <EmptyState
          scene="calendar"
          title={m.schedules_empty_title()}
          description={m.schedules_empty_description()}
          action={{
            label: m.schedules_add(),
            icon: <PlusIcon className="size-icon" aria-hidden />,
            onAction: () => setMode({ type: 'new' }),
          }}
        />
        {drawer}
      </section>
    );
  }

  const chosen = mode?.type === 'selected' ? items.find((item) => item.id === mode.id) : undefined;
  // The desk always has one schedule open; the phone opens one only when tapped.
  const selectedItem = narrow ? (chosen ?? null) : isCreating ? null : (chosen ?? items[0] ?? null);

  const heading = items.length === 1 ? m.schedules_count_one() : m.schedules_count_other({ count: items.length });

  const list = (
    <section
      aria-label={m.schedules_title()}
      className="flex min-w-0 flex-col gap-sm max-md:-mx-md max-md:flex-1 max-md:overflow-y-auto max-md:px-md max-md:pb-phone-clear md:w-1/3"
    >
      <div className="flex items-center justify-between gap-sm pl-md">
        <h3 className="text-caps text-muted-foreground">{heading}</h3>
        <ActionButton
          variant="outline"
          label={m.schedules_add()}
          icon={<PlusIcon className="size-icon" aria-hidden />}
          className="min-h-touch"
          onClick={() => setMode({ type: 'new' })}
        />
      </div>
      <ul className="flex flex-col rounded-lg border border-border p-2xs max-md:shrink-0 md:min-h-0 md:overflow-y-auto">
        {items.map((item, index) => (
          <ScheduleRow
            key={item.id}
            item={item}
            label={resolveActionLabel(item)}
            selected={!isCreating && selectedItem?.id === item.id}
            first={index === 0}
            now={now}
            onSelect={() => setMode({ type: 'selected', id: item.id })}
          />
        ))}
      </ul>
    </section>
  );
  const detail = (
    <section aria-label={m.schedules_edit_section()} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {isCreating && !narrow ? (
        <Panel
          title={m.schedules_new_title()}
          subtitle={m.schedules_new_subtitle()}
          className="min-h-0 overflow-y-auto"
        >
          {newForm}
        </Panel>
      ) : selectedItem?.readonly ? (
        <ReadonlySchedulePanel item={selectedItem} label={resolveActionLabel(selectedItem)} now={now} />
      ) : selectedItem ? (
        <EditSchedulePanel
          key={selectedItem.id}
          item={selectedItem}
          label={resolveActionLabel(selectedItem)}
          now={now}
          onSave={async (input) => {
            await updateMutation.mutateAsync(input);
          }}
          onRunNow={async (id) => {
            await runNowMutation.mutateAsync({ id });
          }}
          onDelete={async (id) => {
            await deleteMutation.mutateAsync({ id });
            setMode(null);
          }}
        />
      ) : null}
    </section>
  );
  if (narrow) {
    return selectedItem ? (
      <PhoneDetail onBack={() => setMode(null)}>{detail}</PhoneDetail>
    ) : (
      <div className="flex min-h-0 flex-1">
        {list}
        {drawer}
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 gap-lg pb-xl">
      {list}
      {detail}
    </div>
  );
}
