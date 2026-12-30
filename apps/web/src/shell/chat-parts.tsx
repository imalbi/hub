import { ArrowUpIcon, CopyIcon } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { useRef, useState, type ReactNode } from 'react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@hub/server';
import { ApprovalCard, type ApprovalCardLabels, type ApprovalStatus } from '../components/ui/approval-card.tsx';
import { ActionButton } from '../components/ui/action-button.tsx';
import type { ChatNoticeLabels } from '../components/ui/chat-notice.tsx';
import {
  ClarifyingQuestion,
  type ClarifyingQuestionLabels,
  type QuestionAnswer,
} from '../components/ui/clarifying-question.tsx';
import { TodayLineLink } from '../components/today-row.tsx';
import { ThinkingTrace, type ThinkingStep, type ThinkingTraceLabels } from '../components/ui/thinking-trace.tsx';
import { moduleUIs } from '../lib/modules.ts';
import { useNarrow } from '../lib/use-narrow.ts';
import { m } from '../paraglide/messages.js';
import { moduleLabel } from '../settings/module-label.ts';
import { AssistantText } from './assistant-markdown.ts';
import { buildTurnTrace, type RawTurnStep } from './chat-trace.ts';
import { ProposalCard } from './proposal-card.tsx';
import { asRecord } from './proposal-fields.ts';
import { SHIFTS_ACTION } from './proposal-shifts.ts';
import { HubResultLines, hubResultClass } from './hub-result.tsx';
import { hubDay } from './use-hub-search.ts';
import { ShiftsCard } from './shifts-card.tsx';

type RouterOutputs = inferRouterOutputs<AppRouter>;
export type ConversationData = RouterOutputs['assistant']['conversation'];
export type ConversationTurn = ConversationData['turns'][number];
export type AssistantAnswer = RouterOutputs['assistant']['ask'];
export type RegistryAction = RouterOutputs['registry']['list'][number];
export type PendingConfirmation =
  RouterOutputs['confirmations']['onPending'] extends AsyncIterable<infer T, unknown, unknown>
    ? T extends ReadonlyArray<infer Item>
      ? Item
      : never
    : never;

export interface LiveTurnExtras {
  steps?: AssistantAnswer['steps'];
  options?: AssistantAnswer['options'];
  clarification?: string;
  followUp?: string;
  cloud?: boolean;
  closedModule?: string;
}

export interface TrackedApproval {
  item: {
    id: string;
    name: string;
    action: string;
    input?: unknown;
    expiresAt: number;
    label?: string;
    proposal?: boolean;
    turnId: number | null;
    writer: string | null;
  };
  status: ApprovalStatus;
  createdId?: string;
  failure?: string;
}

export function getThinkingTraceLabels(): ThinkingTraceLabels {
  return {
    running: { tools: m.chat_tool_running() },
    done: m.chat_trace_done(),
    error: m.chat_trace_error(),
    cancelled: m.chat_cancelled(),
    stepFailed: m.chat_trace_step_failed(),
    more: (count) => m.chat_trace_more({ count }),
  };
}

export function getClarifyingLabels(): ClarifyingQuestionLabels {
  return {
    waiting: m.chat_clarify_waiting(),
    skippedPrefix: m.chat_clarify_skipped(),
    continueLabel: m.chat_clarify_continue(),
    skip: m.chat_clarify_skip(),
    otherLabel: m.chat_clarify_other(),
    typeAnswer: m.chat_clarify_other_placeholder(),
    sendAnswer: m.chat_clarify_send(),
  };
}

export function getApprovalLabels(): ApprovalCardLabels {
  return {
    pending: m.chat_approval_title(),
    approved: m.chat_approval_done(),
    denied: m.chat_approval_denied(),
    expired: m.chat_approval_expired(),
    neededPrefix: m.chat_approval_title(),
  };
}

export function getChatNoticeLabels(): ChatNoticeLabels {
  return {
    reconnecting: m.chat_error_offline(),
    retryIdle: m.chat_error_retry(),
    retryPending: m.chat_error_retrying(),
    offlineIdle: m.chat_error_retry(),
    offlinePending: m.chat_error_retrying(),
    showDetails: m.chat_error_details_show(),
    hideDetails: m.chat_error_details_hide(),
  };
}

function formatStepOutput(output: string): string {
  const trimmed = output.trim();
  if (!trimmed) return m.chat_trace_empty();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return output;
  }
}

function fallbackOutcomeForTurn(turn: ConversationTurn, hasAttachedApproval: boolean): string | null {
  if (turn.outcome) return turn.outcome;
  switch (turn.status) {
    case 'awaiting_confirmation':
      return hasAttachedApproval ? null : m.chat_status_awaiting_confirmation();
    case 'no_action':
    case 'unsupported':
      return m.chat_status_no_action();
    case 'action_failed':
      return m.chat_status_action_failed();
    case 'model_unavailable':
      return m.chat_status_model_unavailable();
    case 'cancelled':
      return m.chat_cancelled();
    default:
      return null;
  }
}

export function UserBubble({ text }: { text: string }) {
  return (
    <p className="m-0 max-w-4/5 self-end rounded-lg bg-muted px-sm py-xs text-label font-normal wrap-break-word text-foreground">
      {text}
    </p>
  );
}

export function ChatApprovalItem({
  approval,
  registryByPath,
  onApprove,
  onDeny,
  onExpire,
}: {
  approval: TrackedApproval;
  registryByPath: ReadonlyMap<string, RegistryAction>;
  onApprove: (item: TrackedApproval['item'], edited?: Record<string, unknown>) => Promise<void>;
  onDeny: (item: TrackedApproval['item']) => void;
  onExpire: (item: TrackedApproval['item']) => void;
}) {
  const actionMeta = registryByPath.get(approval.item.action);
  const title = actionMeta?.label ?? approval.item.action;
  const expiredSent = useRef(false);
  const expire = () => {
    if (expiredSent.current) return;
    expiredSent.current = true;
    onExpire(approval.item);
  };

  if (approval.item.proposal && approval.item.action === SHIFTS_ACTION)
    return (
      <ShiftsCard
        input={approval.item.input}
        status={approval.status}
        onApprove={(edited) => onApprove(approval.item, edited)}
        onDeny={() => onDeny(approval.item)}
        onExpire={expire}
      />
    );

  const OwnCard = approval.item.proposal
    ? moduleUIs.find((module) => module.proposals?.[approval.item.action])?.proposals?.[approval.item.action]
    : undefined;
  if (OwnCard)
    return (
      <OwnCard
        input={asRecord(approval.item.input)}
        status={approval.status}
        onApprove={(edited) => onApprove(approval.item, edited)}
        onDeny={() => onDeny(approval.item)}
        onExpire={expire}
      />
    );

  if (approval.item.proposal)
    return (
      <ProposalCard
        item={{ input: approval.item.input, label: actionMeta?.label ?? approval.item.label ?? approval.item.action }}
        status={approval.status}
        action={actionMeta}
        actionName={approval.item.action}
        createdId={approval.createdId}
        onApprove={(edited) => onApprove(approval.item, edited)}
        onDeny={() => onDeny(approval.item)}
        onExpire={expire}
      />
    );

  return (
    <ApprovalCard
      title={title}
      description={m.chat_approval_description()}
      details={[
        { label: m.chat_approval_action_label(), value: approval.item.action },
        { label: m.chat_approval_where_label(), value: m.chat_approval_where_pc() },
      ]}
      status={approval.status}
      destructive={Boolean(actionMeta?.danger) || Boolean(approval.failure)}
      error={approval.failure}
      errorFinal={Boolean(approval.failure)}
      expiresAt={approval.item.expiresAt}
      approveLabel={m.chat_approval_hold()}
      holdLabel={m.confirmation_confirm_hold()}
      doneLabel={m.confirmation_confirmed()}
      denyLabel={m.chat_approval_deny()}
      labels={
        approval.failure
          ? { ...getApprovalLabels(), pending: m.confirmation_failed({ label: title }) }
          : getApprovalLabels()
      }
      onApprove={() => onApprove(approval.item)}
      onDeny={() => onDeny(approval.item)}
      onExpire={expire}
    />
  );
}

/** Under an assistant reply: copies its text, without the sources. */
function CopyReplyButton({ text }: { text: string }) {
  const [status, setStatus] = useState<'idle' | 'error'>('idle');
  return (
    <div className="-mt-xs -ml-sm flex min-h-touch items-center gap-2xs">
      <ActionButton
        variant="ghost"
        // Rejects where the browser offers no clipboard, so the failure is told like any other.
        action={async () => navigator.clipboard.writeText(text)}
        onError={() => setStatus('error')}
        onReset={() => setStatus('idle')}
        resetAfter={status === 'error' ? 5000 : 2000}
        icon={<CopyIcon aria-hidden="true" className="size-icon-sm" />}
        labels={{ idle: m.chat_copy_reply(), success: m.chat_copied(), error: m.chat_copy_failed() }}
        aria-label={m.chat_copy_reply()}
        title={m.chat_copy()}
        className="media-transport min-h-touch min-w-touch pointer-fine:opacity-0 pointer-fine:group-focus-within/turn:opacity-100 pointer-fine:group-hover/turn:opacity-100"
      />
      {/* The button announces it; this is the same sentence for the eye. */}
      {status === 'error' && (
        <span aria-hidden="true" className="text-caption text-danger">
          {m.chat_copy_failed()}
        </span>
      )}
    </div>
  );
}

/** A page of Hub opens in place, one of the web in its own window. */
function SourceLink({ href, children }: { href: string; children: ReactNode }) {
  if (href.startsWith('/'))
    return (
      <TodayLineLink href={href} className={hubResultClass}>
        {children}
      </TodayLineLink>
    );
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={hubResultClass}>
      {children}
    </a>
  );
}

/** One ready follow-up reply, rendered below the latest assistant answer. */
export function FollowUpRow({
  text,
  disabled = false,
  onSelect,
}: {
  text: string;
  disabled?: boolean;
  onSelect: (text: string) => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onSelect(text)}
      className="flex min-h-2xl w-full cursor-pointer items-center justify-between gap-sm rounded-lg border border-dashed border-foreground/30 bg-transparent py-xs pr-sm pl-md text-left text-label font-normal text-foreground transition-colors hover:bg-muted/40 focus-visible:outline focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
    >
      <span>{text}</span>
      <ArrowUpIcon aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
    </button>
  );
}

export function ChatTurnItem({
  turn,
  extras,
  registryByPath,
  approvals,
  busy,
  followUp,
  followUpDisabled = false,
  onFollowUp,
  onClarifyReply,
  onApprove,
  onDeny,
  onExpire,
}: {
  turn: ConversationTurn;
  extras: LiveTurnExtras | undefined;
  registryByPath: ReadonlyMap<string, RegistryAction>;
  approvals: ReadonlyArray<TrackedApproval>;
  busy: boolean;
  followUp?: string | null;
  followUpDisabled?: boolean;
  onFollowUp?: (text: string) => void;
  onClarifyReply: (turn: ConversationTurn, question: string, reply: string) => void;
  onApprove: (item: TrackedApproval['item'], edited?: Record<string, unknown>) => Promise<void>;
  onDeny: (item: TrackedApproval['item']) => void;
  onExpire: (item: TrackedApproval['item']) => void;
}) {
  const [openStepIndex, setOpenStepIndex] = useState<number | null>(null);
  const traceLabels = getThinkingTraceLabels();
  const clarifyLabels = getClarifyingLabels();
  const narrow = useNarrow();
  const liveSteps = extras?.steps;

  // Hide the pending awaiting-confirmation step pill when its inline ApprovalCard renders directly below.
  const rawSteps: RawTurnStep[] = liveSteps
    ? liveSteps.map((step) => ({
        path: step.path,
        label: step.label,
        rawStatus: step.status,
        output: step.result,
      }))
    : turn.actions.map((action) => ({
        path: action.path,
        label: registryByPath.get(action.path)?.label,
        rawStatus: action.status,
      }));

  const visibleSteps = approvals.length
    ? rawSteps.filter((step) => step.rawStatus !== 'awaiting confirmation')
    : rawSteps;

  const trace = buildTurnTrace({
    steps: visibleSteps,
    resolveModuleName: moduleLabel,
    formatModuleFailed: (mod) => m.chat_trace_module_failed({ module: mod }),
  });

  const traceSteps: ThinkingStep[] = trace.steps.map((step, index) => {
    const hasOutput = step.output !== undefined;
    const isExpanded = hasOutput && openStepIndex === index;
    return {
      label: step.label,
      status: step.status,
      interactive: hasOutput,
      expanded: isExpanded,
      panel: isExpanded ? (
        <div className="pr-2xs pb-xs pl-lg">
          <pre className="rounded-md bg-muted/60 px-sm py-xs font-sans text-caption leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">
            {formatStepOutput(step.output ?? '')}
          </pre>
        </div>
      ) : null,
    };
  });

  function handleStepClick(_step: ThinkingStep, index: number) {
    if (trace.steps[index]?.output === undefined) return;
    setOpenStepIndex((current) => (current === index ? null : index));
  }

  const doneContent = trace.hasFailure ? (
    <span>
      {trace.summarySegments.map((segment, index) => (
        <span key={`${segment.moduleName}-${index}`}>
          {index > 0 ? ', ' : null}
          <span className={segment.failed ? 'text-danger' : undefined}>{segment.text}</span>
        </span>
      ))}
    </span>
  ) : undefined;

  const clarificationText = extras?.clarification ?? turn.question;
  const awaitingClarification = turn.status === 'clarification' && Boolean(clarificationText);
  const completedClarification = turn.status !== 'clarification' && Boolean(clarificationText) && Boolean(turn.reply);

  const mappedOptions = (extras?.options ?? []).map((opt) => ({
    id: opt.reply,
    label: opt.label,
    ...(opt.detail ? { description: opt.detail } : {}),
  }));

  const outcome = fallbackOutcomeForTurn(turn, approvals.length > 0);

  function handleClarifyAnswer(answer: QuestionAnswer) {
    if (busy || !clarificationText) return;
    const reply = answer.other ?? answer.ids[0] ?? answer.labels[0] ?? '';
    if (!reply.trim()) return;
    onClarifyReply(turn, clarificationText, reply.trim());
  }

  return (
    <div className="group/turn flex flex-col gap-sm">
      {turn.request ? <UserBubble text={turn.request} /> : null}
      {traceSteps.length > 0 && (
        <ThinkingTrace
          variant="tools"
          status={trace.status}
          doneLabel={trace.summaryLabel}
          doneContent={doneContent}
          steps={traceSteps}
          onStepClick={handleStepClick}
          labels={traceLabels}
        />
      )}
      {/* With nothing to choose from the question reads as a message: the composer below already answers it. */}
      {awaitingClarification && clarificationText && mappedOptions.length === 0 ? (
        <AssistantText text={clarificationText} className="text-label leading-relaxed font-normal text-foreground" />
      ) : null}
      {awaitingClarification && clarificationText && mappedOptions.length > 0 ? (
        <ClarifyingQuestion
          question={clarificationText}
          options={mappedOptions}
          allowOther
          onAnswer={handleClarifyAnswer}
          labels={clarifyLabels}
        />
      ) : null}
      {completedClarification && clarificationText && turn.reply ? (
        <ClarifyingQuestion
          question={clarificationText}
          options={[]}
          answer={{ ids: [turn.reply], labels: [turn.reply] }}
          onAnswer={() => {}}
          labels={clarifyLabels}
        />
      ) : null}
      {outcome ? (
        <AssistantText text={outcome} className="text-label leading-relaxed font-normal text-foreground" />
      ) : null}
      {turn.outcome?.trim() ? <CopyReplyButton text={turn.outcome} /> : null}
      {turn.sources?.length ? (
        <div className="flex flex-col gap-2xs">
          <p className="m-0 text-caption text-muted-foreground">
            {turn.sources.every(({ module }) => module === 'web') ? m.chat_sources_web() : m.chat_sources()}
          </p>
          <ul className="-mx-xs flex flex-col gap-2xs">
            {turn.sources.map((source) => (
              <li key={`${source.href} ${source.title}`} className="min-w-0">
                <SourceLink href={source.href}>
                  <HubResultLines
                    title={source.title}
                    titleClassName="truncate"
                    meta={[
                      source.module === 'web' ? URL.parse(source.href)?.hostname : moduleLabel(source.module),
                      hubDay(source.day),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  />
                </SourceLink>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {/* The phone has no Privacy page: there the sentence stands alone. */}
      {extras?.closedModule && !narrow ? (
        <Link
          to="/desk/settings/privacy"
          className="inline-flex min-h-touch items-center self-start rounded-full border border-border px-md text-label text-foreground transition-colors hover:bg-muted focus-visible:outline focus-visible:outline-accent"
        >
          {m.privacy_open()}
        </Link>
      ) : null}
      {extras?.cloud ? <p className="m-0 text-label text-muted-foreground">{m.assistant_cloud_note()}</p> : null}
      {approvals.map((approval) => (
        <ChatApprovalItem
          key={approval.item.id}
          approval={approval}
          registryByPath={registryByPath}
          onApprove={onApprove}
          onDeny={onDeny}
          onExpire={onExpire}
        />
      ))}
      {followUp && onFollowUp && !awaitingClarification && approvals.length === 0 ? (
        <div className="flex flex-col gap-2xs">
          {followUp.split('\n').map((text) => (
            <FollowUpRow key={text} text={text} disabled={followUpDisabled} onSelect={onFollowUp} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
