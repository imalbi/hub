import { useEffect, useRef, useState, type ReactNode } from 'react';
import { PencilSimpleIcon, XIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { TRPCClientError } from '@trpc/client';
import { PcOffNote } from '../components/pc-off-note.tsx';
import type { ApprovalStatus } from '../components/ui/approval-card.tsx';
import { ChatNotice } from '../components/ui/chat-notice.tsx';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { PromptComposer } from '../components/ui/prompt-composer.tsx';
import { ToolCall } from '../components/ui/tool-call.tsx';
import { useNodeState } from '../lib/node-state.ts';
import { formatPeerError, isPeerOfflineError } from '../lib/peer-error.ts';
import { useTRPC, useTRPCClient } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import {
  ChatApprovalItem,
  ChatTurnItem,
  getChatNoticeLabels,
  getToolCallLabels,
  UserBubble,
  type AssistantAnswer,
  type ConversationTurn,
  type LiveTurnExtras,
  type RegistryAction,
  type TrackedApproval,
} from './chat-parts.tsx';

function makeRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface FailedAsk {
  text: string;
  error: unknown;
  clarification?: { question: string; reply: string; historyId: number | null };
}

interface PendingAsk {
  text: string;
  reply?: string;
  streamedText: string;
  completedTurnId?: number | null;
}

export type ChatViewProps = {
  mode?: 'page' | 'panel';
  onClose?: () => void;
  titleSlot?: ReactNode;
  headerSlot?: ReactNode;
  contentSlot?: ReactNode;
  hideNewConversation?: boolean;
};

export function ChatView({
  mode = 'page',
  onClose,
  titleSlot,
  headerSlot,
  contentSlot,
  hideNewConversation = false,
}: ChatViewProps = {}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const nodesState = useNodeState();

  const stateQuery = useQuery(trpc.assistant.state.queryOptions());
  const conversationQuery = useQuery(trpc.assistant.conversation.queryOptions());
  const registryQuery = useQuery(trpc.registry.list.queryOptions());
  const pendingConfirmations = useSubscription(trpc.confirmations.onPending.subscriptionOptions());

  const confirmMutation = useMutation(trpc.confirmations.confirm.mutationOptions());
  const denyMutation = useMutation(trpc.confirmations.deny.mutationOptions());
  const newConvMutation = useMutation(
    trpc.assistant.newConversation.mutationOptions({
      onSuccess: async () => {
        setPendingAsk(null);
        setFailedAsk(null);
        setExtrasByTurnId({});
        setConfirmationTurnMap({});
        setResolvedApprovals({});
        await queryClient.invalidateQueries({ queryKey: trpc.assistant.conversation.queryKey() });
      },
    }),
  );

  const [draft, setDraft] = useState('');
  const [pendingAsk, setPendingAsk] = useState<PendingAsk | null>(null);
  const [failedAsk, setFailedAsk] = useState<FailedAsk | null>(null);
  const [extrasByTurnId, setExtrasByTurnId] = useState<Record<number, LiveTurnExtras>>({});
  const [confirmationTurnMap, setConfirmationTurnMap] = useState<Record<string, number>>({});
  const [resolvedApprovals, setResolvedApprovals] = useState<Record<string, TrackedApproval>>({});
  const streamAbortRef = useRef<(() => void) | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const focusedPanelRef = useRef(false);

  const conversation = conversationQuery.data;
  const conversationId = conversation?.conversationId;
  const turns = conversation?.turns ?? [];

  const registryByPath = new Map<string, RegistryAction>();
  for (const action of registryQuery.data ?? []) {
    registryByPath.set(action.path, action);
  }

  // With a cloud model set up the assistant still answers while the PC is off.
  const pcOff =
    nodesState?.role === 'primary' &&
    nodesState.peers.length > 0 &&
    nodesState.peers.every((peer) => !peer.online) &&
    !stateQuery.data?.cloud;
  const assistantDisabled = stateQuery.data?.enabled === false;
  const busy = pendingAsk !== null;
  const composerDisabled = pcOff || assistantDisabled || conversationQuery.isPending;

  useEffect(() => {
    if (mode !== 'panel' || composerDisabled || focusedPanelRef.current) return;
    focusedPanelRef.current = true;
    composerWrapRef.current?.querySelector('textarea')?.focus();
  }, [mode, composerDisabled]);

  const activeClarificationTurn = turns
    .toReversed()
    .find((turn) => turn.status === 'clarification' && Boolean(turn.question));

  const livePending = pendingConfirmations.data ?? [];
  const allApprovals = new Map<string, TrackedApproval>();
  for (const item of livePending) {
    // Wait until an in-flight ask maps its confirmation id to the new turn so HoldButton never remounts mid-hold.
    if (busy && !(item.id in confirmationTurnMap) && !(item.id in resolvedApprovals)) continue;
    const resolved = resolvedApprovals[item.id];
    allApprovals.set(item.id, {
      item,
      status: resolved ? resolved.status : 'pending',
      turnId: confirmationTurnMap[item.id] ?? resolved?.turnId ?? null,
    });
  }
  for (const [id, resolved] of Object.entries(resolvedApprovals)) {
    if (!allApprovals.has(id)) {
      allApprovals.set(id, resolved);
    }
  }

  // Group approvals under their originating turn; fallback unmapped active approvals to an awaiting turn or the bottom.
  const resolvedTurnIds = new Set(
    Object.values(resolvedApprovals)
      .map((entry) => entry.turnId)
      .filter((id): id is number => typeof id === 'number'),
  );
  const awaitingTurn = turns
    .toReversed()
    .find((turn) => turn.status === 'awaiting_confirmation' && !resolvedTurnIds.has(turn.id));
  const approvalsByTurnId = new Map<number, TrackedApproval[]>();
  const orphanApprovals: TrackedApproval[] = [];
  for (const approval of allApprovals.values()) {
    const targetTurnId = approval.turnId ?? awaitingTurn?.id ?? null;
    if (targetTurnId !== null && turns.some((turn) => turn.id === targetTurnId)) {
      const existing = approvalsByTurnId.get(targetTurnId) ?? [];
      existing.push(approval);
      approvalsByTurnId.set(targetTurnId, existing);
    } else {
      orphanApprovals.push(approval);
    }
  }

  useEffect(() => {
    return () => {
      streamAbortRef.current?.();
    };
  }, []);

  const streamedText = pendingAsk?.streamedText ?? '';
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    if (turns.length === 0 && !busy && !streamedText && livePending.length === 0 && !failedAsk && !pcOff) return;
    node.scrollTo({ top: node.scrollHeight });
  }, [turns.length, busy, streamedText, livePending.length, failedAsk, pcOff]);

  function submitAsk(text: string, clarification?: { question: string; reply: string; historyId: number | null }) {
    const trimmed = text.trim();
    if (!trimmed || busy || composerDisabled) return;

    streamAbortRef.current?.();
    let cancelled = false;
    let settled = false;

    setFailedAsk(null);
    setPendingAsk({ text: trimmed, reply: clarification?.reply, streamedText: '' });
    if (!clarification) setDraft('');

    const requestId = makeRequestId();
    const activeConv = conversationId;
    let sub: { unsubscribe: () => void } | null = null;

    const cleanup = () => {
      if (streamAbortRef.current === cancel) {
        streamAbortRef.current = null;
      }
    };

    const finish = () => {
      cleanup();
      setPendingAsk(null);
    };

    async function settleRefresh(allQueries: boolean) {
      try {
        await (allQueries
          ? queryClient.invalidateQueries()
          : queryClient.invalidateQueries({ queryKey: trpc.assistant.conversation.queryKey() }));
      } finally {
        finish();
      }
    }

    const cancel = () => {
      if (cancelled || settled) return;
      cancelled = true;
      cleanup();
      sub?.unsubscribe();
      void settleRefresh(false);
    };

    streamAbortRef.current = cancel;

    sub = client.assistant.askStream.subscribe(
      {
        requestId,
        text: trimmed,
        ...(activeConv ? { conversationId: activeConv } : {}),
        ...(clarification ? { clarification } : {}),
      },
      {
        onStarted() {
          if (cancelled || settled) return;
          setPendingAsk((prev) => (prev ? { ...prev, streamedText: '' } : null));
        },
        onData(event) {
          if (cancelled) return;
          if (event.type === 'chunk') {
            setPendingAsk((prev) => (prev ? { ...prev, streamedText: prev.streamedText + event.text } : null));
            return;
          }
          settled = true;
          const result: AssistantAnswer = event.answer;
          const historyId = result.historyId ?? null;
          setPendingAsk((prev) => (prev ? { ...prev, completedTurnId: historyId } : null));
          if (historyId !== null) {
            setExtrasByTurnId((prev) => ({
              ...prev,
              [historyId]: {
                steps: result.steps,
                options: result.options,
                clarification: result.clarification,
                cloud: result.cloud,
              },
            }));
            const idsToMap: Record<string, number> = {};
            for (const step of result.steps) {
              if (step.confirmationId) idsToMap[step.confirmationId] = historyId;
            }
            if (Object.keys(idsToMap).length > 0) {
              setConfirmationTurnMap((prev) => ({ ...prev, ...idsToMap }));
            }
          }
          void settleRefresh(true);
        },
        onError(error) {
          if (cancelled || settled) return;
          settled = true;
          setFailedAsk({ text: trimmed, error, clarification });
          void settleRefresh(false);
        },
        onComplete() {
          if (cancelled || settled) return;
          settled = true;
          void settleRefresh(false);
        },
      },
    );
  }

  function handleComposerSubmit(value: string) {
    if (activeClarificationTurn?.question) {
      setDraft('');
      submitAsk(activeClarificationTurn.request ?? value, {
        question: activeClarificationTurn.question,
        reply: value,
        historyId: activeClarificationTurn.id,
      });
      return;
    }
    submitAsk(value);
  }

  function handleClarifyReply(turn: ConversationTurn, question: string, reply: string) {
    submitAsk(turn.request ?? reply, {
      question,
      reply,
      historyId: turn.id,
    });
  }

  function handleStop() {
    streamAbortRef.current?.();
  }

  function handleNewConversation() {
    streamAbortRef.current?.();
    streamAbortRef.current = null;
    newConvMutation.mutate();
  }

  // `edited` is a proposal's input after the owner's edit: the collapsed row shows what was really saved.
  function markApproval(item: TrackedApproval['item'], status: ApprovalStatus, edited?: Record<string, unknown>) {
    setResolvedApprovals((prev) => ({
      ...prev,
      [item.id]: {
        item: edited ? { ...item, input: edited } : item,
        status,
        turnId: confirmationTurnMap[item.id] ?? awaitingTurn?.id ?? null,
      },
    }));
  }

  async function handleApprove(item: TrackedApproval['item'], edited?: Record<string, unknown>) {
    try {
      await confirmMutation.mutateAsync({ id: item.id, confirmed: true, ...(edited ? { input: edited } : {}) });
      markApproval(item, 'approved', edited);
      await queryClient.invalidateQueries();
    } catch (error) {
      if (isPeerOfflineError(error)) throw error;
      // A proposal the server refused (BAD_REQUEST) stays pending so the owner can fix it; anything else is gone.
      if (item.proposal && error instanceof TRPCClientError && error.data?.code === 'BAD_REQUEST') throw error;
      markApproval(item, 'expired');
    }
  }

  function handleDeny(item: TrackedApproval['item']) {
    void denyMutation
      .mutateAsync({ id: item.id })
      .then(() => {
        markApproval(item, 'denied');
      })
      .catch(() => {
        markApproval(item, 'expired');
      });
  }

  function handleExpire(item: TrackedApproval['item']) {
    markApproval(item, 'expired');
  }

  const showPendingAsk =
    pendingAsk !== null &&
    (pendingAsk.completedTurnId === undefined ||
      (pendingAsk.completedTurnId !== null && !turns.some((turn) => turn.id === pendingAsk.completedTurnId)));

  const showEmpty =
    !conversationQuery.isPending &&
    !conversationQuery.isError &&
    turns.length === 0 &&
    !pendingAsk &&
    !failedAsk &&
    orphanApprovals.length === 0 &&
    !pcOff;

  const chips = [m.chat_chip_tomorrow(), m.chat_chip_study(), m.chat_chip_mail()];

  const RootTag = mode === 'panel' ? 'div' : 'main';
  const rootClassName =
    mode === 'panel'
      ? 'flex h-full min-h-0 flex-col font-sans text-foreground'
      : 'fixed inset-0 mx-auto flex w-full max-w-dialog-sm flex-col overflow-hidden bg-background pt-safe-top pr-safe-right pl-safe-left font-sans text-foreground';
  const headerClassName =
    mode === 'panel'
      ? 'flex shrink-0 items-center justify-between gap-xs px-md pt-md pb-xs'
      : 'flex shrink-0 items-center justify-between gap-xs px-md pt-chat-header-top pb-xs';

  return (
    <RootTag className={rootClassName}>
      <header className={headerClassName}>
        {mode === 'panel' ? (
          (headerSlot ?? <h2 className="text-title text-foreground">{m.assistant_title()}</h2>)
        ) : (
          <>
            {titleSlot ?? <h1 className="text-label">{m.chat_title()}</h1>}
            {headerSlot}
          </>
        )}
        <span className="flex items-center">
          {hideNewConversation ? (
            mode === 'page' ? (
              <span aria-hidden="true" className="size-touch shrink-0" />
            ) : null
          ) : (
            <button
              type="button"
              aria-label={m.chat_new_conversation()}
              disabled={newConvMutation.isPending}
              onClick={handleNewConversation}
              className="flex min-h-touch min-w-touch cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline focus-visible:outline-accent disabled:opacity-50"
            >
              <PencilSimpleIcon aria-hidden="true" className="size-icon" />
            </button>
          )}
          {onClose ? (
            <button
              type="button"
              aria-label={m.assistant_close()}
              onClick={onClose}
              className="flex min-h-touch min-w-touch cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline focus-visible:outline-accent"
            >
              <XIcon aria-hidden="true" className="size-icon" />
            </button>
          ) : null}
        </span>
      </header>

      {contentSlot ? (
        contentSlot
      ) : (
        <>
          <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col gap-md overflow-y-auto px-md py-sm">
            {conversationQuery.isPending ? (
              <div className="flex flex-1 items-center justify-center">
                <p className="text-caption text-muted-foreground">{m.chat_loading()}</p>
              </div>
            ) : null}

            {conversationQuery.isError ? (
              <ChatNotice
                kind={isPeerOfflineError(conversationQuery.error) ? 'offline' : 'error'}
                title={isPeerOfflineError(conversationQuery.error) ? m.pc_off() : m.chat_error_title()}
                description={formatPeerError(conversationQuery.error, m.pc_off(), m.chat_load_error())}
                onRetry={() => void conversationQuery.refetch()}
                labels={getChatNoticeLabels()}
              />
            ) : null}

            {!pcOff && assistantDisabled ? (
              <ChatNotice
                kind="error"
                title={m.chat_disabled_title()}
                description={m.chat_disabled()}
                labels={getChatNoticeLabels()}
              />
            ) : null}

            {showEmpty ? (
              <div className="flex flex-1 flex-col items-center justify-center py-lg">
                <EmptyState
                  scene="notes"
                  title={m.chat_empty_title()}
                  description={m.chat_empty_description()}
                  action={
                    <div className="flex flex-wrap justify-center gap-xs">
                      {chips.map((chip) => (
                        <button
                          key={chip}
                          type="button"
                          disabled={busy || composerDisabled}
                          onClick={() => submitAsk(chip)}
                          className="min-h-touch cursor-pointer rounded-full border border-border bg-surface px-md py-xs text-caption text-foreground transition-colors hover:bg-muted focus-visible:outline focus-visible:outline-accent disabled:opacity-50"
                        >
                          {chip}
                        </button>
                      ))}
                    </div>
                  }
                />
              </div>
            ) : null}

            {turns.map((turn) => (
              <ChatTurnItem
                key={turn.id}
                turn={turn}
                extras={extrasByTurnId[turn.id]}
                registryByPath={registryByPath}
                approvals={approvalsByTurnId.get(turn.id) ?? []}
                busy={busy}
                onClarifyReply={handleClarifyReply}
                onApprove={handleApprove}
                onDeny={handleDeny}
                onExpire={handleExpire}
              />
            ))}

            {orphanApprovals.map((approval) => (
              <ChatApprovalItem
                key={approval.item.id}
                approval={approval}
                registryByPath={registryByPath}
                onApprove={handleApprove}
                onDeny={handleDeny}
                onExpire={handleExpire}
              />
            ))}

            {showPendingAsk ? (
              <div className="flex flex-col gap-sm">
                {!pendingAsk.reply ? <UserBubble text={pendingAsk.text} /> : <UserBubble text={pendingAsk.reply} />}
                {pendingAsk.streamedText ? (
                  <p className="m-0 text-label leading-relaxed font-normal whitespace-pre-wrap text-foreground">
                    {pendingAsk.streamedText}
                  </p>
                ) : (
                  <ToolCall
                    name="assistant.ask"
                    title={m.chat_tool_running()}
                    status="running"
                    labels={getToolCallLabels()}
                  />
                )}
              </div>
            ) : null}

            {failedAsk ? (
              <div className="flex flex-col gap-sm">
                {turns[turns.length - 1]?.request !== failedAsk.text ? <UserBubble text={failedAsk.text} /> : null}
                <ChatNotice
                  kind={isPeerOfflineError(failedAsk.error) ? 'offline' : 'error'}
                  title={isPeerOfflineError(failedAsk.error) ? m.pc_off() : m.chat_error_title()}
                  description={formatPeerError(failedAsk.error, m.pc_off(), m.chat_error_generic())}
                  onRetry={() => submitAsk(failedAsk.text, failedAsk.clarification)}
                  labels={getChatNoticeLabels()}
                />
              </div>
            ) : null}

            {pcOff ? (
              <div className="mt-auto">
                <PcOffNote compact />
              </div>
            ) : null}
          </div>

          <div
            ref={composerWrapRef}
            className={`shrink-0 px-sm pt-xs ${mode === 'panel' ? 'pb-md' : 'pb-chat-bottom'}`}
          >
            <PromptComposer
              value={draft}
              onValueChange={setDraft}
              onSubmit={handleComposerSubmit}
              onStop={handleStop}
              status={busy ? 'streaming' : 'ready'}
              placeholder={m.chat_placeholder()}
              disabled={composerDisabled}
              disabledReason={pcOff ? m.chat_pc_off_reason() : undefined}
              maxLength={300}
              labels={{
                send: m.chat_send(),
                stop: m.chat_stop(),
                sending: m.chat_sending(),
              }}
            />
          </div>
        </>
      )}
    </RootTag>
  );
}
