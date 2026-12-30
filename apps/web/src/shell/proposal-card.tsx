import { useRouter } from '@tanstack/react-router';
import { daysRuleLabel } from '../modules/calendar/rule-label.ts';
import { requestCalendarHighlight } from '../modules/calendar/highlight.ts';
import { firstSeriesDay } from '../modules/calendar/series-rule.ts';
import { z } from '../lib/zod-csp.ts';
import { TRPCClientError } from '@trpc/client';
import { useState } from 'react';
import { ApprovalCard, type ApprovalStatus } from '../components/ui/approval-card.tsx';
import { Button } from '../components/ui/button.tsx';
import { Input } from '../components/ui/input.tsx';
import { Select } from '../components/ui/select.tsx';
import { m } from '../paraglide/messages.js';
import type { PendingConfirmation } from './chat-parts.tsx';
import type { RegistryAction } from './palette-input.ts';
import {
  applyEdits,
  asRecord,
  displayValue,
  editableFields,
  fieldText,
  proposalFields,
  type ProposalField,
} from './proposal-fields.ts';

const fieldLabels: Record<string, () => string> = {
  title: m.proposal_field_what,
  text: m.proposal_field_what,
  label: m.proposal_field_what,
  day: m.proposal_field_day,
  forDay: m.proposal_field_day,
  start: m.proposal_field_time,
  end: m.proposal_field_to,
  scheduledAt: m.proposal_field_when,
  person: m.proposal_field_who,
  kind: m.proposal_field_kind,
  place: m.proposal_field_place,
  with: m.proposal_field_with,
  people: m.proposal_field_with,
  name: m.proposal_field_name,
  role: m.proposal_field_role,
  aliases: m.proposal_field_aliases,
  group: m.proposal_field_group,
  under: m.proposal_field_under,
  word: m.proposal_field_word,
  parentWord: m.proposal_field_parent_word,
  every: m.proposal_field_every,
  fromDay: m.proposal_field_from,
  untilDay: m.proposal_field_until,
};
const choiceLabels: Record<string, () => string> = {
  event: m.proposal_choice_event,
  shift: m.proposal_choice_shift,
  said: m.proposal_choice_said,
  did: m.proposal_choice_did,
  parent: m.proposal_choice_parent,
  partner: m.proposal_choice_partner,
  directed: m.proposal_choice_directed,
  other: m.proposal_choice_other,
};
const choiceLabel = (option: string) => choiceLabels[option]?.() ?? option;
// A split shift has the same field twice: start, end, start1, end1.
const fieldLabel = (name: string) => fieldLabels[name.replace(/\d+$/, '')]?.() ?? name;
const inputTypes = { text: 'text', time: 'time', number: 'number', datetime: 'datetime-local', list: 'text' } as const;

export function ProposalForm({
  fields,
  values,
  setValues,
  pending,
  failed,
  failedText = m.proposal_error(),
  saveLabel = m.proposal_save(),
  onSave,
  onCancel,
}: {
  fields: readonly ProposalField[];
  values: Record<string, string>;
  setValues: (next: Record<string, string>) => void;
  pending: boolean;
  failed: boolean;
  failedText?: string;
  saveLabel?: string;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <form
      className="mt-sm flex flex-col gap-sm"
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
    >
      <div className="grid grid-cols-2 gap-x-sm gap-y-sm">
        {fields.map((field) => {
          const half =
            (field.kind !== 'text' && field.kind !== 'list') || field.name === 'day' || field.name === 'forDay';
          const span = half ? '' : 'col-span-2';
          const change = (value: string) => setValues({ ...values, [field.name]: value });
          return field.kind === 'choice' ? (
            <Select
              key={field.name}
              label={fieldLabel(field.name)}
              className={span}
              options={field.options.map((option) => ({ value: option, label: choiceLabel(option) }))}
              value={values[field.name] ?? null}
              onValueChange={change}
              disabled={pending}
            />
          ) : (
            <Input
              key={field.name}
              label={fieldLabel(field.name)}
              className={span}
              type={inputTypes[field.kind]}
              value={values[field.name] ?? ''}
              onValueChange={change}
              maxLength={field.maxLength}
              disabled={pending}
            />
          );
        })}
      </div>
      {failed ? (
        <p role="alert" className="text-caption text-danger">
          {failedText}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-xs">
        <Button variant="outline" onClick={onCancel}>
          {m.proposal_cancel()}
        </Button>
        <Button type="submit" disabled={pending}>
          {saveLabel}
        </Button>
      </div>
    </form>
  );
}

/** "Colloquio ...: lunedì 14 dicembre, 11:15": the saved row, built from the fields the form knows. */
function summarize(input: Record<string, unknown>, fields: ReadonlyMap<string, ProposalField>, fallback: string) {
  const text = [input.title, input.text, input.label].find((value) => typeof value === 'string' && value !== '');
  const when = ['day', 'forDay', 'start']
    .map((name) => input[name])
    .filter((value) => value !== undefined && value !== null && value !== '')
    .map((value, index) => (index === 0 ? displayValue(fields.get('day'), value) : String(value)))
    .join(', ');
  return [typeof text === 'string' ? text : fallback, when].filter(Boolean).join(': ');
}

const seriesDaySchema = z.object({
  fromDay: z.iso.date(),
  untilDay: z.iso.date().nullish(),
  every: z.number().int().min(2).max(28).nullish(),
  days: z.array(
    z.object({
      weekday: z.number().int().min(1).max(7).optional(),
      offset: z.number().int().min(0).max(27).optional(),
      monthDay: z.number().int().min(1).max(31).optional(),
      month: z.number().int().min(1).max(12).optional(),
    }),
  ),
});

function calendarTargetDay(actionName: string | undefined, input: Record<string, unknown>): string | null {
  if (actionName === 'calendar.add') return typeof input.day === 'string' ? input.day : null;
  if (actionName === 'calendar.addSeries') {
    const parsed = seriesDaySchema.safeParse(input);
    return parsed.success ? firstSeriesDay(parsed.data) : null;
  }
  return null;
}

/** An assistant proposal: nothing is saved until Aggiungi. Modifica opens the fields of the action's own input schema. */
export function ProposalCard({
  item,
  status,
  action,
  actionName,
  createdId,
  onApprove,
  onDeny,
  onExpire,
}: {
  item: Pick<PendingConfirmation, 'input' | 'label'>;
  status: ApprovalStatus;
  action: RegistryAction | undefined;
  actionName?: string | undefined;
  createdId?: string | undefined;
  /** Rejects when the server refuses the edited input, so the form can say so. */
  onApprove: (edited?: Record<string, unknown>) => Promise<void>;
  onDeny: () => void;
  onExpire: () => void;
}) {
  const router = useRouter();
  const input = asRecord(item.input);
  const fields = editableFields(proposalFields(action?.schema ?? null), input);
  const [editing, setEditing] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [failedText, setFailedText] = useState<string>();
  const fieldByName = new Map(fields.map((field) => [field.name, field]));

  function openEditor() {
    setValues(Object.fromEntries(fields.map((field) => [field.name, fieldText(field, input[field.name])])));
    setFailedText(undefined);
    setEditing(true);
  }

  async function approve(edited?: Record<string, unknown>) {
    setPending(true);
    setFailedText(undefined);
    async function attempt() {
      try {
        await onApprove(edited);
      } catch (error) {
        const conflict = error instanceof TRPCClientError && error.data?.code === 'CONFLICT';
        setFailedText(conflict ? m.proposal_conflict() : m.proposal_error());
      }
    }
    await attempt().finally(() => {
      setPending(false);
    });
  }

  const details = Object.entries(input)
    .filter(([name, value]) => fieldByName.has(name) && value !== null && value !== undefined && value !== '')
    .map(([name, value]) => {
      const field = fieldByName.get(name);
      const text = displayValue(field, value);
      return { label: fieldLabel(name), value: field?.kind === 'choice' ? choiceLabel(text) : text };
    });
  // `days` is a list of objects, which no field draws: a monthly or yearly rule would be approved unseen.
  const rule = daysRuleLabel(input.days);
  if (rule) details.push({ label: m.calendar_repeat(), value: rule });

  const title = status === 'pending' ? item.label : summarize(input, fieldByName, item.label);
  const targetDay = status === 'approved' && createdId ? calendarTargetDay(actionName, input) : null;
  const seeButton =
    targetDay && createdId ? (
      <Button
        variant="outline"
        className="-my-2xs shrink-0"
        onClick={() => {
          requestCalendarHighlight(createdId, targetDay);
          router.history.push(`/desk/calendar?day=${targetDay}`);
        }}
      >
        {m.proposal_see()}
      </Button>
    ) : undefined;

  return (
    <ApprovalCard
      title={title}
      details={details}
      status={status}
      decidedAction={seeButton}
      labels={{
        pending: m.proposal_title(),
        approved: m.proposal_added(),
        denied: m.proposal_denied(),
        expired: m.proposal_expired(),
        neededPrefix: m.proposal_title(),
      }}
      tapApprove
      error={failedText}
      approveLabel={m.proposal_add()}
      denyLabel={m.proposal_cancel()}
      editLabel={m.proposal_edit()}
      {...(fields.length > 0 ? { onEdit: openEditor } : {})}
      editing={editing}
      editor={
        <ProposalForm
          fields={fields}
          values={values}
          setValues={setValues}
          pending={pending}
          failed={failedText !== undefined}
          failedText={failedText}
          onSave={() => void approve(applyEdits(input, fields, values))}
          onCancel={onDeny}
        />
      }
      onApprove={() => approve()}
      onDeny={onDeny}
      onExpire={onExpire}
    />
  );
}
