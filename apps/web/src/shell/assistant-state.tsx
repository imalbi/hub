import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { TRPCClientError } from '@trpc/client';
import type { ApprovalStatus } from '../components/ui/approval-card.tsx';
import { useNodeState } from '../lib/node-state.ts';
import { isPeerOfflineError } from '../lib/peer-error.ts';
import { answerMayHaveWritten, refreshAfterAction } from '../lib/refresh-after-action.ts';
import { useTRPC, useTRPCClient } from '../lib/trpc.ts';
import { appendQuotedDraft } from '../components/selection-bar-layout.ts';
import { m } from '../paraglide/messages.js';
import { openQuestion } from './chat-days.ts';
import { classifyApprovalError, confirmationFailureDetail } from './confirmation-utils.ts';
import {
  type AssistantAnswer,
  type ConversationData,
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

export interface FailedAsk {
  text: string;
  error: unknown;
  clarification?: { question: string; reply: string; historyId: number | null };
}

export interface PendingAsk {
  text: string;
  reply?: string;
  streamedText: string;
  completedTurnId?: number | null;
}

export type AssistantBackgroundStatus = 'idle' | 'streaming' | 'ready';

export interface AssistantStateValue {
  draft: string;
  setDraft: (value: string) => void;
  pendingAsk: PendingAsk | null;
  failedAsk: FailedAsk | null;
  extrasByTurnId: Record<number, LiveTurnExtras>;
  turns: ConversationTurn[];
  conversationLoading: boolean;
  conversationError: unknown;
  refetchConversation: () => Promise<unknown>;
  registryByPath: Map<string, RegistryAction>;
  approvalsByTurnId: Map<number, TrackedApproval[]>;
  orphanApprovals: TrackedApproval[];
  livePendingCount: number;
  showPendingAsk: boolean;
  pcOff: boolean;
  pcOffline: boolean;
  assistantDisabled: boolean;
  busy: boolean;
  composerDisabled: boolean;
  newConversationPending: boolean;
  backgroundStatus: AssistantBackgroundStatus;
  beginBackgroundRun: () => (completed: boolean) => void;
  submitAsk: (text: string, clarification?: { question: string; reply: string; historyId: number | null }) => void;
  /** A question typed in the desk bar: sent, or left in the draft while the chat cannot take it. */
  askFromBar: (text: string) => void;
  /** Opens the assistant panel and appends a quoted selection to the composer without sending. */
  openWithQuote: (text: string) => void;
  /** Opens the assistant panel with the given draft (if provided) and focuses the composer without sending. */
  openWithDraft: (text?: string) => void;
  /** Stores live turn extras (steps, options, clarification) from a voice turn so the Assistant renders them. */
  recordAnswerExtras: (answer: AssistantAnswer) => void;
  barAsks: number;
  /** True once per askFromBar, for the chat view that takes the focus. */
  claimBarFocus: () => boolean;
  handleComposerSubmit: (value: string) => void;
  handleClarifyReply: (turn: ConversationTurn, question: string, reply: string) => void;
  handleStop: () => void;
  handleNewConversation: () => void;
  handleApprove: (item: TrackedApproval['item'], edited?: Record<string, unknown>) => Promise<void>;
  handleDeny: (item: TrackedApproval['item']) => void;
  handleExpire: (item: TrackedApproval['item']) => void;
}

const AssistantStateContext = createContext<AssistantStateValue | null>(null);

function useAssistantController({
  onAssistantPage,
  onOpenPanel,
}: {
  onAssistantPage: boolean;
  onOpenPanel?: () => void;
}): AssistantStateValue {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const nodesState = useNodeState();

  const stateQuery = useQuery(trpc.assistant.state.queryOptions());
  const conversationQuery = useQuery(
    trpc.assistant.conversation.queryOptions(undefined, { meta: { inlineError: true } }),
  );
  const registryQuery = useQuery(trpc.registry.list.queryOptions());
  const pendingConfirmations = useSubscription(trpc.confirmations.onPending.subscriptionOptions());

  const confirmMutation = useMutation(trpc.confirmations.confirm.mutationOptions({ meta: { inlineError: true } }));
  const denyMutation = useMutation(trpc.confirmations.deny.mutationOptions());

  const [draft, setDraft] = useState('');
  const [pendingAsk, setPendingAsk] = useState<PendingAsk | null>(null);
  const [failedAsk, setFailedAsk] = useState<FailedAsk | null>(null);
  const [extrasByTurnId, setExtrasByTurnId] = useState<Record<number, LiveTurnExtras>>({});
  const [resolvedApprovals, setResolvedApprovals] = useState<Record<string, TrackedApproval>>({});
  const [externalBusyCount, setExternalBusyCount] = useState(0);
  const [settledOffPageRunId, setSettledOffPageRunId] = useState(0);
  const [acknowledgedRunId, setAcknowledgedRunId] = useState(0);

  const [barAsks, setBarAsks] = useState(0);

  const claimedBarAsksRef = useRef(0);
  const runCounterRef = useRef(0);
  const onAssistantPageRef = useRef(onAssistantPage);
  const streamAbortRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    onAssistantPageRef.current = onAssistantPage;
  }, [onAssistantPage]);

  useEffect(() => {
    return () => {
      streamAbortRef.current?.();
    };
  }, []);

  if (onAssistantPage && settledOffPageRunId > acknowledgedRunId) {
    setAcknowledgedRunId(settledOffPageRunId);
  }

  const newConvMutation = useMutation(
    trpc.assistant.newConversation.mutationOptions({
      onSuccess: async () => {
        setPendingAsk(null);
        setFailedAsk(null);
        setExtrasByTurnId({});
        setResolvedApprovals({});
        setSettledOffPageRunId(0);
        setAcknowledgedRunId(0);
        await queryClient.invalidateQueries({ queryKey: trpc.assistant.conversation.queryKey() });
      },
    }),
  );

  const conversation: ConversationData | undefined = conversationQuery.data;
  const conversationId = conversation?.conversationId;
  // The server saves a turn as running at once: a refetch mid-answer would show it next to its own pending bubble.
  const turns = (conversation?.turns ?? []).filter(
    (turn) => !(pendingAsk && !pendingAsk.reply && turn.status === 'running' && turn.request === pendingAsk.text),
  );

  const registryByPath = new Map<string, RegistryAction>();
  for (const action of registryQuery.data ?? []) {
    registryByPath.set(action.path, action);
  }

  // With a cloud model set up the assistant still answers while the PC is off.
  const pcOffline =
    nodesState?.role === 'primary' && nodesState.peers.length > 0 && nodesState.peers.every((peer) => !peer.online);
  const pcOff = pcOffline && !stateQuery.data?.cloud;
  const assistantDisabled = stateQuery.data?.enabled === false;
  const busy = pendingAsk !== null || externalBusyCount > 0;
  const composerDisabled = pcOff || assistantDisabled || conversationQuery.isPending;

  const livePending = pendingConfirmations.data ?? [];
  const allApprovals = new Map<string, TrackedApproval>();
  for (const item of livePending) {
    const placed = item.writer !== null || turns.some((turn) => turn.id === item.turnId);
    // Wait until the turn of an in-flight ask is listed, so HoldButton never remounts mid-hold.
    if (busy && !placed && !(item.id in resolvedApprovals)) continue;
    allApprovals.set(item.id, resolvedApprovals[item.id] ?? { item, status: 'pending' });
  }
  for (const [id, resolved] of Object.entries(resolvedApprovals)) {
    if (!allApprovals.has(id)) {
      allApprovals.set(id, resolved);
    }
  }

  // A card stands under the message that asked for it. One asked elsewhere (an agent, a past conversation) goes to
  // the bottom of the main chat, except a specialist's: its own thread draws it.
  const approvalsByTurnId = new Map<number, TrackedApproval[]>();
  const orphanApprovals: TrackedApproval[] = [];
  for (const approval of allApprovals.values()) {
    const { turnId, writer } = approval.item;
    if (turnId !== null && (writer !== null || turns.some((turn) => turn.id === turnId))) {
      const existing = approvalsByTurnId.get(turnId) ?? [];
      existing.push(approval);
      approvalsByTurnId.set(turnId, existing);
    } else {
      orphanApprovals.push(approval);
    }
  }

  function beginBackgroundRun() {
    const runId = runCounterRef.current + 1;
    runCounterRef.current = runId;
    setExternalBusyCount((count) => count + 1);
    let ended = false;
    return (completed: boolean) => {
      if (ended) return;
      ended = true;
      setExternalBusyCount((count) => Math.max(0, count - 1));
      if (completed && !onAssistantPageRef.current) {
        setSettledOffPageRunId(runId);
      }
    };
  }

  function recordAnswerExtras(result: AssistantAnswer) {
    const historyId = result.historyId ?? null;
    if (historyId === null) return;
    setExtrasByTurnId((prev) => ({
      ...prev,
      [historyId]: {
        steps: result.steps,
        options: result.options,
        clarification: result.clarification,
        followUp: result.followUp,
        cloud: result.cloud,
        closedModule: result.closedModule,
      },
    }));
  }

  function submitAsk(
    text: string,
    clarification?: { question: string; reply: string; historyId: number | null },
    keepDraft = false,
  ) {
    const trimmed = text.trim();
    if (!trimmed || busy || composerDisabled) return;

    streamAbortRef.current?.();
    let cancelled = false;
    let settled = false;
    const runId = runCounterRef.current + 1;
    runCounterRef.current = runId;

    setFailedAsk(null);
    setPendingAsk({ text: trimmed, reply: clarification?.reply, streamedText: '' });
    if (!clarification && !keepDraft) setDraft('');

    const requestId = makeRequestId();
    const activeConv = conversationId;
    let sub: { unsubscribe: () => void } | null = null;

    const cleanup = () => {
      if (streamAbortRef.current === cancel) {
        streamAbortRef.current = null;
      }
    };

    const finish = (markReadyIfOffPage: boolean) => {
      cleanup();
      setPendingAsk(null);
      if (markReadyIfOffPage && !onAssistantPageRef.current) {
        setSettledOffPageRunId(runId);
      }
    };

    async function settleRefresh(mayWrite: boolean, markReadyIfOffPage: boolean) {
      const work = mayWrite
        ? refreshAfterAction(queryClient)
        : queryClient.invalidateQueries({ queryKey: trpc.assistant.conversation.queryKey() });
      await work.finally(() => {
        finish(markReadyIfOffPage);
      });
    }

    const cancel = () => {
      if (cancelled || settled) return;
      cancelled = true;
      cleanup();
      sub?.unsubscribe();
      void settleRefresh(false, false);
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
            recordAnswerExtras(result);
          }
          void settleRefresh(answerMayHaveWritten(result, registryByPath), true);
        },
        onError(error) {
          if (cancelled || settled) return;
          settled = true;
          setFailedAsk({ text: trimmed, error, clarification });
          void settleRefresh(false, true);
        },
        onComplete() {
          if (cancelled || settled) return;
          settled = true;
          void settleRefresh(false, true);
        },
      },
    );
  }

  function askFromBar(text: string) {
    setBarAsks((count) => count + 1);
    // Before the first state arrives nobody knows whether the PC is off: the question waits as a draft.
    if (busy || composerDisabled || !nodesState) setDraft((current) => (current ? `${current}\n${text}` : text));
    else submitAsk(text, undefined, true);
  }

  function openWithQuote(text: string) {
    setDraft((current) => appendQuotedDraft(current, text));
    setBarAsks((count) => count + 1);
    onOpenPanel?.();
  }

  function openWithDraft(text?: string) {
    if (text !== undefined) setDraft(text);
    setBarAsks((count) => count + 1);
    onOpenPanel?.();
  }

  // The chat that takes the focus may mount after the question (Inbox on the Assistente page), so a count is claimed.
  function claimBarFocus() {
    if (claimedBarAsksRef.current === barAsks) return false;
    claimedBarAsksRef.current = barAsks;
    return true;
  }

  function handleComposerSubmit(value: string) {
    const activeClarificationTurn = openQuestion(turns);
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
  function markApproval(
    item: TrackedApproval['item'],
    status: ApprovalStatus,
    edited?: Record<string, unknown>,
    createdId?: string,
    failure?: string,
  ) {
    setResolvedApprovals((prev) => ({
      ...prev,
      [item.id]: {
        item: edited ? { ...item, input: edited } : item,
        status,
        ...(createdId ? { createdId } : {}),
        ...(failure ? { failure } : {}),
      },
    }));
  }

  /** The answer never settled it: the live list decides again whether the card is there. */
  function releaseApproval(id: string) {
    setResolvedApprovals((prev) => Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id)));
  }

  async function handleApprove(item: TrackedApproval['item'], edited?: Record<string, unknown>) {
    // The live list drops the item before the answer arrives: held here, the card stays mounted and keeps its state.
    markApproval(item, 'pending');
    const payload = {
      id: item.id,
      confirmed: true as const,
      ...(edited ? { input: edited } : {}),
    };
    async function attempt() {
      const answer = await confirmMutation.mutateAsync(payload);
      markApproval(item, 'approved', edited, answer.id);
      await refreshAfterAction(queryClient);
    }
    try {
      await attempt();
    } catch (error) {
      const outcome = classifyApprovalError(error, Boolean(item.proposal));
      if (outcome === 'release') {
        releaseApproval(item.id);
        throw error;
      }
      if (outcome === 'failed') {
        markApproval(
          item,
          'pending',
          undefined,
          undefined,
          confirmationFailureDetail(error, {
            offline: m.confirmation_failed_offline(),
            generic: m.confirmation_failed_generic(),
          }),
        );
        return;
      }
      markApproval(item, 'expired');
    }
  }

  function handleDeny(item: TrackedApproval['item']) {
    markApproval(item, 'pending');
    void denyMutation
      .mutateAsync({ id: item.id })
      .then(() => {
        markApproval(item, 'denied');
      })
      .catch((error: unknown) => {
        // No code: the request never got there (or the PC is off), and the proposal is still waiting.
        if (isPeerOfflineError(error) || !(error instanceof TRPCClientError) || error.data?.code === undefined) {
          releaseApproval(item.id);
          return;
        }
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

  const backgroundStatus: AssistantBackgroundStatus =
    !onAssistantPage && busy
      ? 'streaming'
      : !onAssistantPage && settledOffPageRunId > acknowledgedRunId
        ? 'ready'
        : 'idle';

  return {
    draft,
    setDraft,
    pendingAsk,
    failedAsk,
    extrasByTurnId,
    turns,
    conversationLoading: conversationQuery.isPending,
    conversationError: conversationQuery.isError ? conversationQuery.error : null,
    refetchConversation: () => conversationQuery.refetch(),
    registryByPath,
    approvalsByTurnId,
    orphanApprovals,
    livePendingCount: livePending.length,
    showPendingAsk,
    pcOff,
    pcOffline,
    assistantDisabled,
    busy,
    composerDisabled,
    newConversationPending: newConvMutation.isPending,
    backgroundStatus,
    beginBackgroundRun: () => beginBackgroundRun(),
    submitAsk,
    askFromBar,
    openWithQuote,
    openWithDraft,
    recordAnswerExtras,
    barAsks,
    claimBarFocus,
    handleComposerSubmit,
    handleClarifyReply,
    handleStop,
    handleNewConversation,
    handleApprove,
    handleDeny,
    handleExpire,
  };
}

/** Provides Desk-wide Assistant streaming state so a running turn survives route switches (decision 11). */
export function AssistantStateProvider({
  children,
  assistantOpen = false,
  onOpenPanel,
}: {
  children: ReactNode;
  assistantOpen?: boolean;
  onOpenPanel?: () => void;
}) {
  const { pathname } = useLocation();
  const value = useAssistantController({
    onAssistantPage: pathname.replace(/\/$/, '') === '/desk/assistant' || assistantOpen,
    onOpenPanel,
  });
  return <AssistantStateContext.Provider value={value}>{children}</AssistantStateContext.Provider>;
}

/** Reads the Desk Assistant state inside DeskShell, or falls back to a standalone controller. */
export function useAssistantState(standaloneOnPage = true): AssistantStateValue {
  const ctx = useContext(AssistantStateContext);
  if (!ctx) {
    throw new Error('useAssistantState must be rendered inside AssistantStateProvider');
  }
  void standaloneOnPage;
  return ctx;
}

export function useOptionalAssistantState(): AssistantStateValue | null {
  return useContext(AssistantStateContext);
}

export { useAssistantController };
