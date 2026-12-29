import {
  ArrowLeftIcon,
  ArrowSquareOutIcon,
  CaretUpIcon,
  CheckIcon,
  PencilSimpleIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { PromptComposer } from '../components/ui/prompt-composer.tsx';
import { ThinkingTrace } from '../components/ui/thinking-trace.tsx';
import { refreshAfterAction } from '../lib/refresh-after-action.ts';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { AssistantText } from './assistant-markdown.ts';
import { useAssistantState } from './assistant-state.tsx';
import { ChatTurnItem, getThinkingTraceLabels, UserBubble, type ConversationTurn } from './chat-parts.tsx';
import { writerUnreadCount } from './inbox-groups.ts';
import { WriterAvatar, writerDisplayName, type InboxItem, type InboxSpecialistInfo } from './inbox-view.tsx';
import { useStickToBottom } from './use-stick-to-bottom.ts';
import { useSpecialistThread } from './specialist-thread-state.tsx';
import { Button, IconButton } from '../components/ui/button.tsx';
import { BUTTON_BASE, BUTTON_SIZES, BUTTON_VARIANTS, type ButtonVariant } from '../components/ui/button-styles.ts';
import { INTERACTION_FOCUS, INTERACTION_PRESS } from '../components/ui/ui-interaction-motion.ts';

// The board's reply pill: 2rem tall and bolder than a compact button.
const REPLY_PILL = 'min-h-xl font-semibold!';

// A reply that opens a link is an anchor, so it takes the house button classes by hand.
function linkPill(variant: ButtonVariant) {
  return `gap-xs no-underline ${BUTTON_BASE} ${BUTTON_SIZES.compact} ${BUTTON_VARIANTS[variant]} ${INTERACTION_PRESS} ${INTERACTION_FOCUS} ${REPLY_PILL}`;
}

const timeFormatter = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });
const dateTimeFormatter = new Intl.DateTimeFormat('it-IT', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

function safeExternalLink(url: string | null | undefined): string | null {
  if (!url) return null;
  if (url.startsWith('/') && !url.startsWith('//')) return url;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function isCardItem(item: InboxItem): boolean {
  return (item.replies !== null && item.replies.length > 0) || item.outcome !== null || item.source !== null;
}

function isOpenProposalItem(item: InboxItem): boolean {
  return item.replies !== null && item.replies.length > 0 && item.outcome === null;
}

function formatWhen(iso: string, now: Date): string {
  const d = new Date(iso);
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? timeFormatter.format(d) : dateTimeFormatter.format(d);
}

function countGroupMessages(turns: readonly ConversationTurn[], items: readonly InboxItem[]): number {
  let count = items.length;
  for (const turn of turns) {
    if (turn.request) count += 1;
    if (turn.outcome) count += 1;
  }
  return count;
}

type TimelineEntry =
  | { kind: 'item'; sortMs: number; tieBreaker: number; item: InboxItem }
  | { kind: 'turn'; sortMs: number; tieBreaker: number; turn: ConversationTurn };

function mergeChronological(items: readonly InboxItem[], turns: readonly ConversationTurn[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [
    ...items.map((item) => ({
      kind: 'item' as const,
      sortMs: new Date(item.createdAt).getTime(),
      tieBreaker: item.id,
      item,
    })),
    ...turns.map((turn) => ({
      kind: 'turn' as const,
      sortMs: new Date(turn.startedAt).getTime(),
      tieBreaker: turn.id,
      turn,
    })),
  ];
  return entries.toSorted((a, b) => a.sortMs - b.sortMs || a.tieBreaker - b.tieBreaker);
}

export type InboxThreadProps = {
  writer: string;
  items: readonly InboxItem[];
  unreadByWriter?: Readonly<Record<string, number>>;
  specialists: readonly InboxSpecialistInfo[];
  mode: 'panel' | 'desk-page' | 'phone';
  onBack: () => void;
  onClose?: () => void;
};

/** Thread view combining a writer's inbox items with specialist assistant turns oldest-to-newest. */
export function InboxThread({ writer, items, unreadByWriter, specialists, mode, onBack, onClose }: InboxThreadProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const specialistInfo = specialists.find((s) => s.name === writer) ?? null;
  const isSpecialist = specialistInfo?.chat === true;
  const specialistThread = useSpecialistThread();
  const pending = specialistThread.getState(writer);
  const { registryByPath, approvalsByTurnId, handleApprove, handleDeny, handleExpire } = useAssistantState();

  const [now] = useState(() => new Date());
  const [draft, setDraft] = useState('');
  const [previousOpen, setPreviousOpen] = useState(false);
  const [replyingKey, setReplyingKey] = useState<string | null>(null);
  const [undoingId, setUndoingId] = useState<number | null>(null);
  const [actionErrors, setActionErrors] = useState<Record<number, string>>({});
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useStickToBottom(scrollRef);

  const writerItems = items.filter((item) => item.writer === writer);
  const unreadCount = writerUnreadCount(writer, writerItems, unreadByWriter);

  const { mutate: markRead } = useMutation(trpc.inbox.markWriterRead.mutationOptions());
  useEffect(() => {
    if (unreadCount > 0) {
      markRead({ writer });
    }
  }, [writer, unreadCount, markRead]);

  const threadQuery = useQuery({
    ...trpc.assistant.thread.queryOptions({ writer }),
    enabled: isSpecialist,
  });

  const newThreadMutation = useMutation(
    trpc.assistant.newThread.mutationOptions({
      onSuccess: () => {
        setPreviousOpen(false);
        void queryClient.invalidateQueries({ queryKey: trpc.assistant.thread.queryKey({ writer }) });
      },
    }),
  );

  const replyMutation = useMutation(
    trpc.inbox.reply.mutationOptions({
      onSuccess: () => {
        void refreshAfterAction(queryClient);
      },
    }),
  );

  const undoMutation = useMutation(
    trpc.inbox.undo.mutationOptions({
      onSuccess: () => {
        void refreshAfterAction(queryClient);
      },
    }),
  );

  const currentTurnCount = threadQuery.data?.currentTurns.length ?? 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (
      !el ||
      (!writer && writerItems.length === 0 && currentTurnCount === 0 && !pending.streamedText && !pending.busy)
    ) {
      return;
    }
    el.scrollTop = el.scrollHeight;
  }, [writer, writerItems.length, currentTurnCount, pending.streamedText, pending.busy]);

  const label = writerDisplayName(writer, specialists);
  const previousGroups = threadQuery.data?.previousGroups ?? [];
  const hasFoldedPrevious = isSpecialist && previousGroups.length > 0 && threadQuery.data?.dividerAt !== null;
  const dividerAt = threadQuery.data?.dividerAt ?? null;
  const dividerMs = dividerAt ? new Date(dividerAt).getTime() : null;

  const previousTurns = previousGroups.flatMap((group) => group.turns);
  const currentTurns = threadQuery.data?.currentTurns ?? [];

  const olderArchivedItems: InboxItem[] = [];
  const openAboveDivider: InboxItem[] = [];
  const currentItems: InboxItem[] = [];

  for (const item of writerItems) {
    const ms = new Date(item.createdAt).getTime();
    if (hasFoldedPrevious && dividerMs !== null && ms <= dividerMs) {
      if (isOpenProposalItem(item)) openAboveDivider.push(item);
      else olderArchivedItems.push(item);
    } else {
      currentItems.push(item);
    }
  }

  const foldedCount = countGroupMessages(previousTurns, olderArchivedItems);
  const foldedLabel =
    foldedCount === 1
      ? m.inbox_previous_conversation_one()
      : m.inbox_previous_conversation_many({ count: String(foldedCount) });

  const foldedEntries = mergeChronological(olderArchivedItems, previousTurns);
  const openAboveEntries = mergeChronological(openAboveDivider, []);
  const currentEntries = mergeChronological(currentItems, currentTurns);

  function handleReply(itemId: number, replyIndex: number) {
    const key = `${itemId}:${replyIndex}`;
    setReplyingKey(key);
    setActionErrors((prev) => {
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    replyMutation.mutate(
      { id: itemId, replyIndex },
      {
        onSettled: () => setReplyingKey((curr) => (curr === key ? null : curr)),
        onError: () => setActionErrors((prev) => ({ ...prev, [itemId]: m.inbox_reply_error() })),
      },
    );
  }

  function handleUndo(itemId: number) {
    setUndoingId(itemId);
    setActionErrors((prev) => {
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    undoMutation.mutate(
      { id: itemId },
      {
        onSettled: () => setUndoingId((curr) => (curr === itemId ? null : curr)),
        onError: () => setActionErrors((prev) => ({ ...prev, [itemId]: m.inbox_undo_error() })),
      },
    );
  }

  function handleSend() {
    if (!isSpecialist || pending.busy) return;
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    specialistThread.ask(writer, text, threadQuery.data?.conversationId);
  }

  function renderInboxItem(item: InboxItem) {
    const safeItemLink = safeExternalLink(item.link);
    const when = formatWhen(item.createdAt, now);

    if (!isCardItem(item)) {
      const text = item.title === 'Aggiornamento posta' ? item.summary : item.summary || item.title;
      return (
        <div key={`inbox-${item.id}`} className="flex flex-col gap-xs">
          <div className="inbox-when">{when}</div>
          <div className="flex flex-col gap-xs">
            <AssistantText text={text} className="text-label leading-relaxed font-normal text-foreground" />
            {safeItemLink ? (
              <a
                href={safeItemLink}
                className={`self-start ${linkPill('secondary')}`}
                target={safeItemLink.startsWith('http') ? '_blank' : undefined}
                rel={safeItemLink.startsWith('http') ? 'noopener noreferrer' : undefined}
              >
                <span>{m.inbox_open_link()}</span>
                {safeItemLink.startsWith('http') ? <ArrowSquareOutIcon size={13} aria-hidden="true" /> : null}
              </a>
            ) : null}
          </div>
        </div>
      );
    }

    const err = actionErrors[item.id];

    return (
      <div key={`inbox-${item.id}`} className="flex flex-col gap-xs">
        {/* A card dates itself in its source line (board TelefonoThreadLavoro); only cards without one keep the time row. */}
        {item.source ? null : <div className="inbox-when">{when}</div>}
        <div className="inbox-pc">
          {item.source ? (
            <div className="inbox-src">
              <WriterAvatar writer={item.writer} size={13} />
              <span>{item.source}</span>
            </div>
          ) : null}
          <AssistantText
            text={item.summary || item.title}
            className="text-label leading-snug font-normal text-foreground"
          />
          {item.outcome !== null ? (
            <div className="inbox-done-row">
              <span className="inbox-done">
                <CheckIcon size={14} aria-hidden="true" />
                <span>{item.outcome}</span>
              </span>
              {item.undo ? (
                <button
                  type="button"
                  className="inbox-un"
                  disabled={undoingId === item.id}
                  onClick={() => handleUndo(item.id)}
                >
                  {m.inbox_undo()}
                </button>
              ) : null}
            </div>
          ) : item.replies && item.replies.length > 0 ? (
            <div className="inbox-rp">
              {item.replies.map((reply, idx) => {
                const url = safeExternalLink(reply.link);
                const variant = reply.primary ? 'primary' : 'secondary';
                if (url) {
                  return (
                    <a
                      key={`${item.id}-reply-${idx}-${reply.label}`}
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={linkPill(variant)}
                      onClick={() => {
                        if (reply.action) handleReply(item.id, idx);
                      }}
                    >
                      <span>{reply.label}</span>
                      <ArrowSquareOutIcon size={13} aria-hidden="true" />
                    </a>
                  );
                }
                return (
                  <Button
                    key={`${item.id}-reply-${idx}-${reply.label}`}
                    variant={variant}
                    size="compact"
                    className={REPLY_PILL}
                    disabled={!reply.action || replyingKey === `${item.id}:${idx}`}
                    onClick={() => handleReply(item.id, idx)}
                  >
                    {reply.label}
                  </Button>
                );
              })}
            </div>
          ) : null}
          {err ? (
            <p role="alert" className="m-0 text-caption text-danger">
              {err}
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  function renderTurn(turn: ConversationTurn) {
    return (
      <div key={`turn-${turn.id}`} className="flex flex-col gap-xs">
        <div className="inbox-when">{formatWhen(turn.startedAt, now)}</div>
        <ChatTurnItem
          turn={turn}
          extras={undefined}
          registryByPath={registryByPath}
          approvals={approvalsByTurnId.get(turn.id) ?? []}
          busy={pending.busy}
          followUp={null}
          onClarifyReply={() => {}}
          onApprove={handleApprove}
          onDeny={handleDeny}
          onExpire={handleExpire}
        />
      </div>
    );
  }

  function renderEntries(entries: readonly TimelineEntry[]) {
    return entries.map((entry) => (entry.kind === 'item' ? renderInboxItem(entry.item) : renderTurn(entry.turn)));
  }

  // On the phone the header line runs edge to edge and the messages scroll right up to it.
  const padClass = mode === 'phone' ? '-mx-md px-md' : 'px-md';
  const rootPadding =
    mode === 'panel'
      ? 'flex min-h-0 flex-1 flex-col gap-md pt-md pb-md'
      : mode === 'desk-page'
        ? 'flex min-h-0 flex-1 flex-col gap-md pt-xs pb-md'
        : 'flex min-h-0 flex-1 flex-col gap-md pt-xs';

  return (
    <div className={rootPadding}>
      <div className={`inbox-thd ${padClass}`}>
        <IconButton label={m.inbox_back_label()} onClick={onBack}>
          <ArrowLeftIcon size={18} aria-hidden="true" />
        </IconButton>

        <div className="inbox-tt">
          <div className="inbox-tt-av" aria-hidden="true">
            <WriterAvatar writer={writer} size={16} />
          </div>
          <div className="inbox-tt-meta">
            <span className="inbox-tt-name">{label}</span>
            {specialistInfo?.chat ? <span className="inbox-tt-desc">{specialistInfo.description}</span> : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-xs">
          {isSpecialist ? (
            <IconButton
              label={m.chat_new_conversation()}
              title={m.chat_new_conversation()}
              disabled={newThreadMutation.isPending || pending.busy}
              onClick={() => newThreadMutation.mutate({ writer })}
            >
              <PencilSimpleIcon aria-hidden="true" className="size-icon" />
            </IconButton>
          ) : null}
          {onClose ? (
            <IconButton label={m.assistant_close()} onClick={onClose}>
              <XIcon aria-hidden="true" className="size-icon" />
            </IconButton>
          ) : null}
        </div>
      </div>

      <div
        ref={stickRef}
        className={
          mode === 'phone'
            ? '-mx-md -mt-md flex min-h-0 flex-1 scroll-pb-phone-clear flex-col gap-md overflow-y-auto px-md pt-md pb-phone-clear'
            : 'flex min-h-0 flex-1 [scrollbar-gutter:stable] flex-col gap-md overflow-y-auto px-md'
        }
      >
        {isSpecialist && threadQuery.isLoading && currentEntries.length === 0 && writerItems.length === 0 ? (
          <p className="m-0 py-md text-center text-label text-muted-foreground">{m.inbox_thread_loading()}</p>
        ) : null}

        {hasFoldedPrevious ? (
          <>
            {foldedCount > 0 ? (
              <button
                type="button"
                className="inbox-old"
                aria-expanded={previousOpen}
                onClick={() => setPreviousOpen((v) => !v)}
              >
                <CaretUpIcon
                  size={12}
                  aria-hidden="true"
                  className={previousOpen ? 'rotate-180 transition-transform' : 'transition-transform'}
                />
                <span>{foldedLabel}</span>
              </button>
            ) : null}
            {previousOpen ? renderEntries(foldedEntries) : null}
            {renderEntries(openAboveEntries)}
            {dividerAt ? (
              <div className="inbox-sep">
                <span>{m.inbox_new_conversation_divider({ time: timeFormatter.format(new Date(dividerAt)) })}</span>
              </div>
            ) : null}
          </>
        ) : null}

        {renderEntries(currentEntries)}

        {pending.busy ? (
          <div className="flex flex-col gap-sm">
            {pending.submittedPrompt ? <UserBubble text={pending.submittedPrompt} /> : null}
            {pending.streamedText ? (
              <AssistantText
                text={pending.streamedText}
                className="text-label leading-relaxed font-normal text-foreground"
              />
            ) : (
              <ThinkingTrace
                variant="tools"
                status="running"
                doneLabel=""
                steps={[]}
                labels={getThinkingTraceLabels()}
              />
            )}
          </div>
        ) : null}

        {pending.error ? (
          <p role="alert" className="m-0 text-label text-danger">
            {pending.error}
          </p>
        ) : null}
      </div>

      {isSpecialist && mode !== 'phone' ? (
        <div className={`shrink-0 ${padClass}`}>
          <PromptComposer
            value={draft}
            onValueChange={setDraft}
            onSubmit={handleSend}
            onStop={() => specialistThread.stop(writer)}
            status={pending.busy ? 'streaming' : 'ready'}
            placeholder={m.inbox_ask_writer({ writer: label })}
            disabled={false}
            labels={{
              send: m.chat_send(),
              stop: m.chat_stop(),
              sending: m.chat_sending(),
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
