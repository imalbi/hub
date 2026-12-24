import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CheckIcon, WarningCircleIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { ApprovalCard, type ApprovalStatus } from '../components/ui/approval-card.tsx';
import { ButtonGroup } from '../components/ui/button-group.tsx';
import { Checkbox } from '../components/ui/checkbox.tsx';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { ProposalForm } from './proposal-card.tsx';
import { asRecord, type ProposalField } from './proposal-fields.ts';
import {
  elides,
  longDay,
  mediumDay,
  shiftRows,
  shiftsInput,
  shortDay,
  spanEnds,
  type ReceivedShift,
  type ShiftRow,
} from './proposal-shifts.ts';

const quietButton =
  'min-h-touch cursor-pointer rounded-md border border-border px-md text-label font-medium text-foreground transition-colors hover:bg-muted';
const mainButton =
  'min-h-touch cursor-pointer rounded-md bg-primary px-md text-label font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-60';

const rowTimes = ({ times }: ShiftRow) => (times.length > 0 ? times : [m.shifts_rest()]);

/** A rest day with no usual shift is not "already there", it is simply free. */
const unchangedText = ({ times }: ShiftRow) => (times.length > 0 ? m.shifts_row_present() : m.shifts_row_free());

function savedText(person: string, rows: readonly ShiftRow[]): string {
  const [first] = rows;
  const last = rows.at(-1);
  if (!first || !last) return person;
  if (first === last)
    return m.shifts_saved_one({ person, day: mediumDay(first.day), times: rowTimes(first).join(', ') });
  const { from, to } = spanEnds(first.day, last.day);
  return m.shifts_saved_many({
    person,
    count: rows.length,
    from: elides(from) ? m.shifts_from_vowel({ day: from }) : m.shifts_from({ day: from }),
    to: elides(to) ? m.shifts_to_vowel({ day: to }) : m.shifts_to({ day: to }),
  });
}

/** The day, then a start and an end for each shift of it. */
function formFields(shifts: readonly ReceivedShift[]): ProposalField[] {
  const field = (name: string, kind: 'text' | 'time'): ProposalField => ({
    name,
    kind,
    required: kind === 'text',
    nullable: kind === 'time',
    options: [],
    maxLength: undefined,
  });
  return [
    field('day', 'text'),
    ...shifts.flatMap((_, index) => [field(`start${index || ''}`, 'time'), field(`end${index || ''}`, 'time')]),
  ];
}

const formValues = (shifts: readonly ReceivedShift[]): Record<string, string> =>
  Object.fromEntries([
    ['day', shifts[0]?.day ?? ''],
    ...shifts.flatMap(({ start, end }, index) => [
      [`start${index || ''}`, start ?? ''],
      [`end${index || ''}`, end ?? ''],
    ]),
  ]);

/** Null when a time has no pair or the day is not a date. Two shifts emptied are one rest day. */
function editedShifts(values: Record<string, string>, count: number): ReceivedShift[] | null {
  const day = (values.day ?? '').trim();
  const pairs = Array.from({ length: count }, (_, index) => ({
    day,
    start: values[`start${index || ''}`] || null,
    end: values[`end${index || ''}`] || null,
  }));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || pairs.some(({ start, end }) => (start === null) !== (end === null)))
    return null;
  const work = pairs.filter(({ start }) => start !== null);
  return work.length > 0 ? work : pairs.slice(0, 1);
}

// The room for the calendar's answer is held from the start: the chat has already scrolled to the end when it comes.
function OneDay({ row, known }: { row: ShiftRow; known: boolean }) {
  return (
    <dl className="mt-sm flex flex-col gap-xs rounded-sm bg-muted px-sm py-xs text-caption tabular-nums">
      <div className="flex items-baseline">
        <dt className="w-ball shrink-0 text-muted-foreground">{m.shifts_new()}</dt>
        <dd className="min-w-0 text-title font-semibold">
          {rowTimes(row).map((time) => (
            <span key={time} className="block">
              {time}
            </span>
          ))}
          {row.unchanged ? (
            <span className="block text-caption font-normal text-muted-foreground">{unchangedText(row)}</span>
          ) : null}
        </dd>
      </div>
      {row.usual.length > 0 ? (
        <div className="flex items-baseline">
          <dt className="w-ball shrink-0 text-muted-foreground">
            {row.replaced ? m.shifts_leaves() : m.shifts_stays()}
          </dt>
          <dd className={row.replaced ? 'text-label text-muted-foreground' : 'text-title font-semibold'}>
            {row.usual.map((time) => (
              <span key={time} className="block">
                {row.replaced ? <s>{time}</s> : time}
              </span>
            ))}
          </dd>
        </div>
      ) : null}
      {known ? null : <div className="text-label">&nbsp;</div>}
    </dl>
  );
}

function rowNote(row: ShiftRow, taken: boolean): ReactNode {
  const usual = row.usual.join(', ');
  if (!taken) return usual ? m.shifts_row_off_stays({ times: usual }) : m.shifts_row_off();
  if (row.unchanged) return unchangedText(row);
  if (row.replaced)
    return (
      <>
        {m.shifts_row_leaves()} <s>{usual}</s>
      </>
    );
  return usual ? m.shifts_row_stays({ times: usual }) : m.shifts_row_free();
}

function ManyDays({
  rows,
  skipped,
  known,
  onTake,
}: {
  rows: readonly ShiftRow[];
  skipped: ReadonlySet<string>;
  /** False until the calendar has answered: a day must not be called free before that. */
  known: boolean;
  onTake: (day: string, taken: boolean) => void;
}) {
  return (
    <ul className="mt-sm divide-y divide-border rounded-sm bg-muted pr-sm">
      {rows.map((row) => {
        const taken = !skipped.has(row.day);
        const quiet = !taken || row.unchanged;
        return (
          <li
            key={row.day}
            className={`flex min-h-ball items-center py-2xs text-label ${taken ? '' : 'text-muted-foreground'}`}
          >
            {row.unchanged && taken ? (
              <span className="flex size-touch items-center justify-center text-muted-foreground" aria-hidden="true">
                <CheckIcon className="size-icon-sm" />
              </span>
            ) : (
              <Checkbox
                touch
                checked={taken}
                aria-label={m.shifts_row_check({ day: shortDay(row.day) })}
                onCheckedChange={(next) => onTake(row.day, next)}
              />
            )}
            <span className="w-ball shrink-0 font-medium">{shortDay(row.day)}</span>
            <span className="min-w-0 flex-1 tabular-nums">
              {rowTimes(row).map((time) => (
                <span key={time} className={`block ${quiet ? '' : 'font-semibold'}`}>
                  {time}
                </span>
              ))}
              <span className="block text-caption text-muted-foreground">{known ? rowNote(row, taken) : '\u00a0'}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** The shifts a person sent, beside what the calendar has on those days. Nothing changes until Salva. */
export function ShiftsCard({
  input: raw,
  status,
  onApprove,
  onDeny,
  onExpire,
}: {
  input: unknown;
  status: ApprovalStatus;
  /** Rejects when the server refuses the shifts, so the card can say so. */
  onApprove: (edited: Record<string, unknown>) => Promise<void>;
  onDeny: () => void;
  onExpire: () => void;
}) {
  const trpc = useTRPC();
  const received = shiftsInput(asRecord(raw));
  const { person } = received;
  const [edited, setEdited] = useState<ReceivedShift[] | null>(null);
  const [form, setForm] = useState<Record<string, string> | null>(null);
  const [formFailed, setFormFailed] = useState(false);
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const [replace, setReplace] = useState(received.replace);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const buttonsRef = useRef<HTMLDivElement>(null);

  const days = edited ?? received.days;
  const preview = useQuery(
    trpc.calendar.previewShifts.queryOptions(
      { person, days },
      { enabled: status === 'pending' && days.length > 0, meta: { inlineError: true } },
    ),
  );
  const rows = shiftRows({ person, days, replace }, preview.data);
  const [first] = rows;
  const last = rows.at(-1);
  const single = rows.length === 1;
  const toSave = rows.filter((row) => !row.unchanged && !skipped.has(row.day));
  // A rest day always takes the usual shift away, so it leaves nothing to choose.
  const choice = rows.some(
    (row) => (row.usual.length > 0 || preview.isPending) && row.times.length > 0 && !skipped.has(row.day),
  );

  async function save() {
    setPending(true);
    setFailed(false);
    try {
      const saved = new Set(toSave.map(({ day }) => day));
      await onApprove({ person, days: days.filter(({ day }) => saved.has(day)), replace });
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  function closeForm() {
    const next = form && editedShifts(form, days.length);
    setFormFailed(!next);
    if (!next) return;
    setEdited(next);
    setForm(null);
  }

  let dates = '';
  if (first && last) {
    const span = spanEnds(first.day, last.day);
    dates = single ? longDay(first.day) : m.shifts_span({ from: span.weekdayFrom, to: span.weekdayTo });
  }
  const question = single ? m.shifts_choice_one({ person }) : m.shifts_choice_many();
  const alert = preview.isError ? m.shifts_read_failed() : failed ? m.shifts_save_failed() : null;
  // An error makes the card taller after the chat has scrolled: bring the buttons back above the message field.
  useEffect(() => {
    if (alert) buttonsRef.current?.scrollIntoView({ block: 'nearest' });
  }, [alert]);
  const title = single ? m.shifts_title_one({ person }) : m.shifts_title_many({ person });

  const body = form ? (
    <ProposalForm
      fields={formFields(days)}
      values={form}
      setValues={setForm}
      pending={false}
      failed={formFailed}
      failedText={m.shifts_edit_invalid()}
      saveLabel={m.shifts_edit_done()}
      onSave={closeForm}
      onCancel={onDeny}
    />
  ) : (
    <>
      {single && first ? (
        <OneDay row={first} known={preview.isSuccess} />
      ) : (
        <ManyDays
          rows={rows}
          skipped={skipped}
          known={preview.isSuccess}
          onTake={(day, taken) =>
            setSkipped((was) => new Set(taken ? [...was].filter((other) => other !== day) : [...was, day]))
          }
        />
      )}
      {choice ? (
        <div className={`mt-sm ${preview.isPending ? 'invisible' : ''}`}>
          <p className="mb-2xs text-caption text-muted-foreground">{question}</p>
          <div className="flex min-h-touch items-center">
            <ButtonGroup
              label={question}
              items={[
                { id: 'replace', label: m.shifts_replace(), active: replace, onClick: () => setReplace(true) },
                { id: 'keep', label: m.shifts_keep(), active: !replace, onClick: () => setReplace(false) },
              ]}
            />
          </div>
        </div>
      ) : null}
      {alert ? (
        <p role="alert" className="mt-sm flex gap-xs text-caption text-danger">
          <WarningCircleIcon className="size-icon-sm shrink-0" aria-hidden="true" />
          {alert}
        </p>
      ) : null}
      <div ref={buttonsRef} className="mt-md flex flex-wrap items-center justify-end gap-xs">
        <button type="button" onClick={onDeny} className={quietButton}>
          {m.proposal_cancel()}
        </button>
        {single ? (
          <button
            type="button"
            onClick={() => {
              setFormFailed(false);
              setForm(formValues(days));
            }}
            className={quietButton}
          >
            {m.proposal_edit()}
          </button>
        ) : null}
        {preview.isError ? (
          <button type="button" onClick={() => void preview.refetch()} className={mainButton}>
            {m.chat_error_retry()}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void save()}
            disabled={pending || !preview.isSuccess || toSave.length === 0}
            className={mainButton}
          >
            {single || toSave.length === 0 ? m.proposal_save_only() : m.shifts_save_days({ count: toSave.length })}
          </button>
        )}
      </div>
    </>
  );

  return (
    <ApprovalCard
      title={status === 'pending' ? title : savedText(person, rows)}
      description={dates}
      status={status}
      labels={{
        pending: m.proposal_title(),
        approved: m.proposal_saved(),
        denied: m.proposal_denied(),
        expired: m.proposal_expired(),
        neededPrefix: m.proposal_title(),
      }}
      editing
      editor={body}
      onDeny={onDeny}
      onExpire={onExpire}
    />
  );
}
