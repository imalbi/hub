import { ArrowUpIcon } from '@phosphor-icons/react';
import { useRef } from 'react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@hub/server';
import { ApprovalCard, type ApprovalCardLabels, type ApprovalStatus } from '../components/ui/approval-card.tsx';
import type { ChatNoticeLabels } from '../components/ui/chat-notice.tsx';
import {
  ClarifyingQuestion,
  type ClarifyingQuestionLabels,
  type QuestionAnswer,
} from '../components/ui/clarifying-question.tsx';
import { ToolCall, type ToolCallLabels, type ToolCallStatus } from '../components/ui/tool-call.tsx';
import { m } from '../paraglide/messages.js';
import { AssistantText } from './assistant-markdown.ts';
import { ProposalCard } from './proposal-card.tsx';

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
  };
  status: ApprovalStatus;
  turnId?: number | null;
}

export function getToolCallLabels(): ToolCallLabels {
  return {
    running: m.chat_tool_running(),
    preparing: m.chat_tool_preparing(),
    done: m.chat_tool_done(),
    error: m.chat_tool_error(),
    denied: m.chat_tool_denied(),
    input: m.chat_tool_input(),
    output: m.chat_tool_output(),
    noArgs: m.chat_tool_empty(),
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

function mapStepStatus(status: 'done' | 'awaiting confirmation' | 'refused' | 'failed' | 'skipped'): ToolCallStatus {
  switch (status) {
    case 'done':
      return 'done';
    case 'awaiting confirmation':
      return 'preparing';
    case 'refused':
    case 'failed':
      return 'error';
    case 'skipped':
      return 'denied';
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

  if (approval.item.proposal)
    return (
      <ProposalCard
        item={{ input: approval.item.input, label: actionMeta?.label ?? approval.item.label ?? approval.item.action }}
        status={approval.status}
        action={actionMeta}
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
      destructive={Boolean(actionMeta?.danger)}
      expiresAt={approval.item.expiresAt}
      approveLabel={m.chat_approval_hold()}
      holdLabel={m.confirmation_confirm_hold()}
      doneLabel={m.confirmation_confirmed()}
      denyLabel={m.chat_approval_deny()}
      labels={getApprovalLabels()}
      onApprove={() => onApprove(approval.item)}
      onDeny={() => onDeny(approval.item)}
      onExpire={expire}
    />
  );
}

/** Ready follow-up reply row rendered below the latest assistant answer. */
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
  const toolLabels = getToolCallLabels();
  const clarifyLabels = getClarifyingLabels();
  const liveSteps = extras?.steps;

  // Hide the pending awaiting-confirmation step pill when its inline ApprovalCard renders directly below.
  const rawSteps = liveSteps
    ? liveSteps.map((step) => ({
        path: step.path,
        title: step.label,
        status: mapStepStatus(step.status),
        rawStatus: step.status,
        output: step.result,
      }))
    : turn.actions.map((action) => ({
        path: action.path,
        title: registryByPath.get(action.path)?.label ?? action.path,
        status: mapStepStatus(action.status),
        rawStatus: action.status,
        output: undefined,
      }));

  const visibleSteps = approvals.length
    ? rawSteps.filter((step) => step.rawStatus !== 'awaiting confirmation')
    : rawSteps;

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
    <div className="flex flex-col gap-sm">
      {turn.request ? <UserBubble text={turn.request} /> : null}
      {visibleSteps.length > 0 && (
        <div className="flex flex-col gap-2xs">
          {visibleSteps.map((step, index) => (
            <ToolCall
              key={`${turn.id}-${step.path}-${index}`}
              name={step.path}
              title={step.title}
              status={step.status}
              output={step.output}
              labels={toolLabels}
            />
          ))}
        </div>
      )}
      {awaitingClarification && clarificationText ? (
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
        <FollowUpRow text={followUp} disabled={followUpDisabled} onSelect={onFollowUp} />
      ) : null}
    </div>
  );
}
