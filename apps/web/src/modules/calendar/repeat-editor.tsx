import { DayField } from '../../components/day-field.tsx';
import { TogglePills } from '../../components/ui/toggle-pills.tsx';
import { StepperInput } from '../../components/ui/stepper-input.tsx';
import { addDays, dayDate } from '../../lib/day.ts';
import { m } from '../../paraglide/messages.js';
import { Select } from '../../components/ui/select.tsx';
import { monthName, ruleLabel } from './rule-label.ts';
import {
  cyclePreview,
  dateFrom,
  monthLength,
  overlappingKeys,
  pairsText,
  ruleKind,
  type DateRule,
  type RuleRow,
} from './series-rule.ts';
import { Input } from '../../components/ui/input.tsx';
import { IconButton } from '../../components/ui/button.tsx';

const PREVIEW_DAYS = 12;
const DEFAULT_CYCLE = 6;
const dateLabel = new Intl.DateTimeFormat('it-IT', { weekday: 'short', day: 'numeric' });

type Props = {
  every: number | null;
  date: DateRule;
  /** `byHand`: the owner picked the day or month, so "Dal" stops moving them. */
  onDate: (date: DateRule, byHand?: boolean) => void;
  rows: RuleRow[];
  fromDay: string;
  untilDay: string;
  /** Times a new day or pair starts with: the ones typed above the switch. */
  seed: { start: string | null; end: string | null };
  onEvery: (every: number | null) => void;
  onRows: (rows: RuleRow[]) => void;
  onFromDay: (day: string) => void;
  onUntilDay: (day: string) => void;
};

/** The repeat rule of a series: weekly weekdays, an N-day cycle, a day of the month or of the year, with time pairs. */
export function RepeatEditor({
  every,
  date,
  onDate,
  rows,
  fromDay,
  untilDay,
  seed,
  onEvery,
  onRows,
  onFromDay,
  onUntilDay,
}: Props) {
  const weekdays = [
    m.calendar_repeat_monday(),
    m.calendar_repeat_tuesday(),
    m.calendar_repeat_wednesday(),
    m.calendar_repeat_thursday(),
    m.calendar_repeat_friday(),
    m.calendar_repeat_saturday(),
    m.calendar_repeat_sunday(),
  ];
  const kind = ruleKind(every, date);
  // A monthly or yearly series has one day, so its rows all carry key 0.
  const keys = date ? [0] : every === null ? [1, 2, 3, 4, 5, 6, 7] : Array.from({ length: every }, (_, index) => index);
  const active = keys.filter((key) => rows.some((row) => row.key === key));
  const bad = overlappingKeys(rows);
  const cycleDate = (key: number) => (fromDay ? dateLabel.format(dayDate(addDays(fromDay, key))) : '');
  function keyName(key: number) {
    switch (kind) {
      case 'weekly':
        return weekdays[key - 1] ?? '';
      case 'cycle':
        return m.calendar_cycle_day({ n: key + 1, date: cycleDate(key) });
      case 'monthly':
      case 'yearly':
        return m.calendar_repeat_times();
    }
  }
  const keyShort = (key: number) => (kind === 'cycle' ? `G${key + 1}` : keyName(key));
  const firstTimes = { start: rows[0]?.start ?? seed.start, end: rows[0]?.end ?? seed.end };

  function chooseMode(next: string) {
    if (next === kind) return;
    // 2024-01-01 was a Monday, the first of its month.
    const from = fromDay || '2024-01-01';
    onEvery(next === 'cycle' ? DEFAULT_CYCLE : null);
    onDate(next === 'monthly' || next === 'yearly' ? dateFrom(from, next === 'yearly') : null);
    const key = next === 'weekly' ? dayDate(from).getDay() || 7 : 0;
    onRows([{ key, ...firstTimes }]);
  }
  function changeEvery(next: number) {
    onEvery(next);
    onRows(rows.filter((row) => row.key < next));
  }
  // A key that stays keeps its pairs; a new one starts from the first pair's times.
  const chooseKeys = (next: number[]) =>
    onRows(
      next.flatMap((key) => {
        const own = rows.filter((row) => row.key === key);
        return own.length ? own : [{ key, ...firstTimes }];
      }),
    );
  const edit = (target: RuleRow, patch: Partial<RuleRow>) =>
    onRows(rows.map((row) => (row === target ? { ...row, ...patch } : row)));
  function addPair(key: number) {
    const at = rows.findLastIndex((row) => row.key === key) + 1;
    onRows([...rows.slice(0, at), { key, start: null, end: null }, ...rows.slice(at)]);
  }

  const rest = keys.filter((key) => !active.includes(key));
  const preview = every === null ? [] : cyclePreview(rows, every, PREVIEW_DAYS);

  return (
    <div className="flex flex-col gap-md">
      <Select
        label={m.calendar_repeat()}
        hideLabel
        options={[
          { value: 'weekly', label: m.calendar_repeat_weekly() },
          { value: 'cycle', label: m.calendar_repeat_cycle() },
          { value: 'monthly', label: m.calendar_repeat_monthly() },
          { value: 'yearly', label: m.calendar_repeat_yearly() },
        ]}
        value={kind}
        onValueChange={chooseMode}
      />
      {date && (
        <div className="flex flex-col gap-xs">
          <div className="flex flex-wrap items-center gap-sm">
            <span className="text-label text-muted-foreground">{m.calendar_month_day()}</span>
            <StepperInput
              value={date.monthDay}
              onValueChange={(monthDay) => onDate({ ...date, monthDay }, true)}
              label={m.calendar_month_day()}
              decreaseLabel={m.calendar_month_day_less()}
              increaseLabel={m.calendar_month_day_more()}
              min={1}
              max={date.month === null ? 31 : monthLength(date.month)}
              className="w-number-field"
            />
            {date.month !== null && (
              <Select
                label={m.calendar_year_month()}
                hideLabel
                className="min-w-number-field flex-1"
                options={Array.from({ length: 12 }, (_, index) => ({
                  value: String(index + 1),
                  label: monthName(index + 1),
                }))}
                value={String(date.month)}
                onValueChange={(value) => {
                  const month = Number(value);
                  onDate({ month, monthDay: Math.min(date.monthDay, monthLength(month)) }, true);
                }}
              />
            )}
          </div>
          <p className="text-label">{ruleLabel(date)}</p>
          {date.month === null && date.monthDay > 28 && (
            <p className="text-caption text-muted-foreground">{m.calendar_month_short()}</p>
          )}
          {date.month === 2 && date.monthDay === 29 && (
            <p className="text-caption text-muted-foreground">{m.calendar_leap_day()}</p>
          )}
        </div>
      )}
      {every !== null && (
        <div className="flex items-center gap-sm">
          <span className="text-label text-muted-foreground">{m.calendar_cycle_of()}</span>
          <StepperInput
            value={every}
            onValueChange={changeEvery}
            label={m.calendar_cycle_of()}
            decreaseLabel={m.calendar_cycle_less()}
            increaseLabel={m.calendar_cycle_more()}
            min={2}
            max={28}
            unit={m.calendar_cycle_days()}
            className="w-number-field"
          />
        </div>
      )}
      {!date && (
        <TogglePills
          label={every === null ? m.calendar_weekdays() : m.calendar_cycle_pills()}
          fill
          options={keys.map((key) => ({
            id: key,
            name: keyShort(key),
            label: every === null ? keyShort(key).slice(0, 3) : `G${key + 1}`,
          }))}
          value={active}
          onValueChange={chooseKeys}
        />
      )}
      {active.map((key) => {
        const pairs = rows.filter((row) => row.key === key);
        const name = keyName(key);
        return (
          <div key={key} className="flex items-start gap-sm">
            <span className="flex min-h-touch w-label-col shrink-0 items-center text-label">{name}</span>
            <div className="flex min-w-0 flex-1 flex-col gap-sm">
              {pairs.map((row, index) => (
                <div key={`${key}-${rows.indexOf(row)}`} className="flex items-center gap-sm">
                  <Input
                    aria-label={m.calendar_repeat_day_start({ day: name })}
                    aria-invalid={bad.has(key) || undefined}
                    type="time"
                    value={row.start ?? ''}
                    onChange={(event) => edit(row, { start: event.target.value || null })}
                    className="min-w-0"
                  />
                  <span className="text-caption text-muted-foreground">{m.calendar_pair_to()}</span>
                  <Input
                    aria-label={m.calendar_repeat_day_end({ day: name })}
                    aria-invalid={bad.has(key) || undefined}
                    type="time"
                    value={row.end ?? ''}
                    onChange={(event) => edit(row, { end: event.target.value || null })}
                    className="min-w-0"
                  />
                  {pairs.length > 1 && (
                    <IconButton
                      variant="outline"
                      label={m.calendar_pair_remove({ times: pairsText([row]) || String(index + 1) })}
                      onClick={() => onRows(rows.filter((other) => other !== row))}
                    >
                      <span className="text-body">×</span>
                    </IconButton>
                  )}
                </div>
              ))}
              {bad.has(key) && (
                <p role="alert" className="text-caption text-danger">
                  {m.calendar_pair_overlap({ day: keyShort(key) })}
                </p>
              )}
              <div>
                <button
                  type="button"
                  aria-label={`${m.calendar_pair_add()}: ${name}`}
                  onClick={() => addPair(key)}
                  className="min-h-touch cursor-pointer px-sm text-label text-accent"
                >
                  {m.calendar_pair_add()}
                </button>
              </div>
            </div>
          </div>
        );
      })}
      {every !== null && rest.length > 0 && (
        <p className="text-caption text-muted-foreground">
          {m.calendar_cycle_rest({ days: rest.map((key) => `G${key + 1}`).join(', ') })}
        </p>
      )}
      {/* Stacked: the picker opens under its own field and needs the whole row. */}
      <div className="flex flex-col gap-md">
        <DayField
          label={kind === 'cycle' ? m.calendar_repeat_from_cycle() : m.calendar_repeat_from()}
          value={fromDay}
          onValueChange={onFromDay}
        />
        <DayField
          label={m.calendar_repeat_until()}
          value={untilDay}
          onValueChange={onUntilDay}
          min={fromDay || undefined}
          clearLabel={m.calendar_repeat_endless()}
        />
      </div>
      {every !== null && fromDay && (
        <div className="flex flex-col gap-xs">
          <span className="text-label text-muted-foreground">{m.calendar_upcoming()}</span>
          <ol className="grid grid-cols-6 gap-3xs">
            {preview.map((day) => (
              <li
                key={day.index}
                className={`flex flex-col gap-3xs rounded-md border px-3xs py-xs text-center ${day.rows.length ? 'border-border' : 'border-dashed border-border text-muted-foreground'}`}
              >
                <span className="text-caption">{cycleDate(day.index)}</span>
                {day.rows.length ? (
                  day.rows.map((row) => (
                    <span key={`${row.start}-${row.end}`} className="text-figure">
                      {pairsText([row])}
                    </span>
                  ))
                ) : (
                  <span className="text-caption">{m.calendar_rest()}</span>
                )}
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}
