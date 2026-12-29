import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@hub/server';
import { CaretRightIcon } from '@phosphor-icons/react';
import { HoldButton } from '../../components/hold-button.tsx';
import { ActionButton } from '../../components/ui/action-button.tsx';
import { useTRPC } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';

type Turn = inferRouterOutputs<AppRouter>['assistant']['history'][number];
const statuses = {
  running: m.assistant_history_running,
  success: m.assistant_history_success,
  answered: m.assistant_history_answered,
  action_failed: m.assistant_history_action_failed,
  clarification: m.assistant_history_clarification,
  no_action: m.assistant_history_no_action,
  unsupported: m.assistant_history_unsupported,
  model_unavailable: m.assistant_history_model_unavailable,
  cancelled: m.assistant_history_cancelled,
  audio_failed: m.assistant_history_audio_failed,
  recognition_failed: m.assistant_history_recognition_failed,
  interrupted: m.assistant_history_interrupted,
  awaiting_confirmation: m.assistant_history_awaiting_confirmation,
};
const actionStatuses = {
  done: m.assistant_history_done,
  'awaiting confirmation': m.assistant_history_awaiting_confirmation,
  refused: m.assistant_history_refused,
  failed: m.assistant_history_failed,
  skipped: m.assistant_history_skipped,
};

function HistoryRow({ turn, remove }: { turn: Turn; remove: (id: number) => Promise<unknown> }) {
  const times = [
    [m.assistant_history_capture(), turn.captureMs],
    [m.assistant_history_transcription(), turn.transcriptionMs],
    [m.assistant_history_planning(), turn.planningMs],
    [m.assistant_history_execution(), turn.executionMs],
  ] as const;
  return (
    <li className="min-w-0 border-t border-dashed border-border py-md">
      <details>
        <summary className="min-h-touch cursor-pointer text-body break-words">
          <span className="text-caption text-muted-foreground">
            <time dateTime={turn.startedAt}>{new Date(turn.startedAt).toLocaleString('it-IT')}</time>
            {' · '}
            {turn.source === 'voice' ? m.assistant_history_voice() : m.assistant_history_text()}
            {' · '}
            {statuses[turn.status]()}
          </span>
          <span className="block">{turn.request ?? m.assistant_history_no_text()}</span>
        </summary>
        <div className="flex flex-col gap-sm py-sm text-caption break-words">
          {turn.question && (
            <p>
              {m.assistant_history_question()}: {turn.question}
            </p>
          )}
          {turn.reply && (
            <p>
              {m.assistant_history_reply()}: {turn.reply}
            </p>
          )}
          {turn.outcome && <p>{turn.outcome}</p>}
          <p className="text-muted-foreground">
            {turn.actions.length ? m.assistant_history_actions() : m.assistant_history_no_actions()}
          </p>
          {turn.actions.length > 0 && (
            <ul>
              {turn.actions.map((action, index) => (
                <li key={index}>
                  {action.path}: {actionStatuses[action.status]()}
                </li>
              ))}
            </ul>
          )}
          {turn.unknownTools.length > 0 && (
            <p>
              {m.assistant_history_unknown()}: {turn.unknownTools.join(', ')}
            </p>
          )}
          <dl className="grid grid-cols-2 gap-xs text-muted-foreground">
            {times.map(([label, duration]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>
                  {duration === null
                    ? m.assistant_history_unavailable()
                    : m.assistant_history_duration({ ms: duration })}
                </dd>
              </div>
            ))}
          </dl>
          <HoldButton
            outline
            label={m.assistant_history_remove_hold({ id: turn.id })}
            idle={m.assistant_history_remove()}
            done={m.assistant_history_removed()}
            onConfirm={() => remove(turn.id)}
          />
        </div>
      </details>
    </li>
  );
}

export function AssistantHistory() {
  const [open, setOpen] = useState(false);
  const trpc = useTRPC();
  const client = useQueryClient();
  const history = useQuery({
    ...trpc.assistant.history.queryOptions(),
    enabled: open,
    refetchInterval: open ? 15000 : false,
    meta: { inlineError: true },
  });
  const refresh = () => client.invalidateQueries({ queryKey: trpc.assistant.history.queryKey() });
  const remove = useMutation(
    trpc.assistant.removeHistory.mutationOptions({ meta: { inlineError: true }, onSuccess: refresh }),
  );
  const clear = useMutation(
    trpc.assistant.clearHistory.mutationOptions({ meta: { inlineError: true }, onSuccess: refresh }),
  );
  return (
    <details
      className="border-t border-dashed border-border py-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="flex min-h-touch cursor-pointer items-center gap-xs text-body">
        <CaretRightIcon className={`size-icon-sm transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden />
        {m.assistant_history_title()}
      </summary>
      {open && (
        <section aria-label={m.assistant_history_title()} className="flex min-w-0 flex-col gap-sm py-sm">
          <p className="text-caption text-muted-foreground">{m.assistant_history_notice()}</p>
          {history.isPending && <output>{m.assistant_history_loading()}</output>}
          {history.isError && (
            <div role="alert">
              <p>{m.assistant_history_error()}</p>
              <ActionButton variant="outline" onClick={() => void history.refetch()}>
                {m.assistant_history_retry()}
              </ActionButton>
            </div>
          )}
          {history.data?.length === 0 && <p>{m.assistant_history_empty()}</p>}
          {!!history.data?.length && (
            <>
              <HoldButton
                outline
                label={m.assistant_history_clear_hold()}
                idle={m.assistant_history_clear()}
                done={m.assistant_history_removed()}
                onConfirm={() => clear.mutateAsync({ confirmed: true })}
              />
              <ul>
                {history.data.map((turn) => (
                  <HistoryRow key={turn.id} turn={turn} remove={(id) => remove.mutateAsync({ id, confirmed: true })} />
                ))}
              </ul>
            </>
          )}
        </section>
      )}
    </details>
  );
}
