import { useEffect, useRef, type ReactNode } from 'react';
import { PencilSimpleIcon, XIcon } from '@phosphor-icons/react';
import { PcOffNote } from '../components/pc-off-note.tsx';
import { ChatNotice } from '../components/ui/chat-notice.tsx';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { PromptComposer } from '../components/ui/prompt-composer.tsx';
import { ThinkingTrace } from '../components/ui/thinking-trace.tsx';
import { formatPeerError, isPeerOfflineError } from '../lib/peer-error.ts';
import { useNarrow } from '../lib/use-narrow.ts';
import { m } from '../paraglide/messages.js';
import { AssistantText } from './assistant-markdown.ts';
import { useAssistantController, useOptionalAssistantState, type AssistantStateValue } from './assistant-state.tsx';
import {
  ChatApprovalItem,
  ChatTurnItem,
  getChatNoticeLabels,
  getThinkingTraceLabels,
  UserBubble,
} from './chat-parts.tsx';

export type ChatViewProps = {
  mode?: 'page' | 'panel' | 'desk-page';
  onClose?: () => void;
  titleSlot?: ReactNode;
  headerSlot?: ReactNode;
  tabsSlot?: ReactNode;
  contentSlot?: ReactNode;
  hideNewConversation?: boolean;
};

export function ChatView(props: ChatViewProps = {}) {
  const shared = useOptionalAssistantState();
  if (shared) return <ChatViewContent {...props} state={shared} />;
  return <StandaloneChatView {...props} />;
}

function StandaloneChatView(props: ChatViewProps) {
  const state = useAssistantController({ onAssistantPage: true });
  return <ChatViewContent {...props} state={state} />;
}

function ChatViewContent({
  mode = 'page',
  onClose,
  titleSlot,
  headerSlot,
  tabsSlot,
  contentSlot,
  hideNewConversation = false,
  state,
}: ChatViewProps & { state: AssistantStateValue }) {
  const narrow = useNarrow();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const focusedPanelRef = useRef(false);

  const {
    draft,
    setDraft,
    pendingAsk,
    failedAsk,
    extrasByTurnId,
    turns,
    conversationLoading,
    conversationError,
    refetchConversation,
    registryByPath,
    approvalsByTurnId,
    orphanApprovals,
    livePendingCount,
    showPendingAsk,
    pcOff,
    pcOffline,
    assistantDisabled,
    busy,
    composerDisabled,
    newConversationPending,
    submitAsk,
    handleComposerSubmit,
    handleClarifyReply,
    handleStop,
    handleNewConversation,
    handleApprove,
    handleDeny,
    handleExpire,
  } = state;

  const isDeskPage = mode === 'desk-page';
  const hideInlineComposer = isDeskPage && narrow;

  useEffect(() => {
    if (mode !== 'panel' || composerDisabled || focusedPanelRef.current) return;
    focusedPanelRef.current = true;
    composerWrapRef.current?.querySelector('textarea')?.focus();
  }, [mode, composerDisabled]);

  const streamedText = pendingAsk?.streamedText ?? '';
  const latestTurn = turns.at(-1);
  const latestFollowUp =
    showPendingAsk || busy || failedAsk || orphanApprovals.length > 0 || !latestTurn
      ? null
      : (extrasByTurnId[latestTurn.id]?.followUp ?? latestTurn.followUp) || null;
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    if (
      turns.length === 0 &&
      !busy &&
      !streamedText &&
      livePendingCount === 0 &&
      !failedAsk &&
      !pcOff &&
      !latestFollowUp
    )
      return;
    node.scrollTo({ top: node.scrollHeight });
  }, [turns.length, busy, streamedText, livePendingCount, failedAsk, pcOff, latestFollowUp]);

  const showEmpty =
    !conversationLoading &&
    !conversationError &&
    turns.length === 0 &&
    !pendingAsk &&
    !failedAsk &&
    orphanApprovals.length === 0 &&
    !pcOff;

  const chips = [m.chat_chip_tomorrow(), m.chat_chip_study(), m.chat_chip_mail()];

  const RootTag = mode === 'page' ? 'main' : 'div';
  const rootClassName =
    mode === 'panel'
      ? 'flex h-full min-h-0 flex-col font-sans text-foreground'
      : isDeskPage
        ? 'flex min-h-0 flex-1 flex-col font-sans text-foreground'
        : 'fixed inset-0 mx-auto flex w-full max-w-dialog-sm flex-col overflow-hidden bg-background pt-safe-top pr-safe-right pl-safe-left font-sans text-foreground';
  const horizontalPad = isDeskPage && narrow ? 'px-0' : 'px-md';
  const headerClassName =
    mode === 'panel'
      ? 'flex shrink-0 items-center justify-between gap-xs px-md pt-md pb-xs'
      : isDeskPage
        ? `flex shrink-0 items-center justify-between gap-xs ${horizontalPad} pt-xs pb-xs`
        : 'flex shrink-0 items-center justify-between gap-xs px-md pt-chat-header-top pb-xs';

  return (
    <RootTag className={rootClassName}>
      <header className={headerClassName}>
        {mode === 'panel' ? (
          (headerSlot ?? <h2 className="text-title text-foreground">{m.assistant_title()}</h2>)
        ) : (
          <>
            {titleSlot ?? <h1 className="text-heading font-semibold text-foreground">{m.assistant_title()}</h1>}
            {headerSlot}
          </>
        )}
        <span className="flex items-center">
          {hideNewConversation ? (
            mode === 'page' || isDeskPage ? (
              <span aria-hidden="true" className="size-touch shrink-0" />
            ) : null
          ) : (
            <button
              type="button"
              aria-label={m.chat_new_conversation()}
              disabled={newConversationPending}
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

      {tabsSlot ? <div className={`shrink-0 ${horizontalPad} pb-xs`}>{tabsSlot}</div> : null}

      {contentSlot ? (
        <div className={`flex min-h-0 flex-1 flex-col ${horizontalPad}`}>{contentSlot}</div>
      ) : (
        <>
          <div
            ref={scrollRef}
            className={`flex min-h-0 flex-1 flex-col gap-md overflow-y-auto ${horizontalPad} pt-sm ${
              hideInlineComposer ? 'pb-phone-clear' : 'pb-sm'
            }`}
          >
            {conversationLoading ? (
              <div className="flex flex-1 items-center justify-center">
                <p className="text-caption text-muted-foreground">{m.chat_loading()}</p>
              </div>
            ) : null}

            {conversationError ? (
              <ChatNotice
                kind={isPeerOfflineError(conversationError) ? 'offline' : 'error'}
                title={isPeerOfflineError(conversationError) ? m.pc_off() : m.chat_error_title()}
                description={formatPeerError(conversationError, m.pc_off(), m.chat_load_error())}
                onRetry={() => void refetchConversation()}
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

            {turns.map((turn, index) => (
              <ChatTurnItem
                key={turn.id}
                turn={turn}
                extras={extrasByTurnId[turn.id]}
                registryByPath={registryByPath}
                approvals={approvalsByTurnId.get(turn.id) ?? []}
                busy={busy}
                followUp={index === turns.length - 1 ? latestFollowUp : null}
                followUpDisabled={busy || composerDisabled}
                onFollowUp={(text) => submitAsk(text)}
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

            {showPendingAsk && pendingAsk ? (
              <div className="flex flex-col gap-sm">
                {!pendingAsk.reply ? <UserBubble text={pendingAsk.text} /> : <UserBubble text={pendingAsk.reply} />}
                {pendingAsk.streamedText ? (
                  <AssistantText
                    text={pendingAsk.streamedText}
                    className="text-label leading-relaxed font-normal text-foreground"
                  />
                ) : (
                  <ThinkingTrace
                    variant="tools"
                    status="running"
                    label={m.chat_tool_running()}
                    steps={[{ label: m.chat_tool_running(), status: 'running' }]}
                    labels={getThinkingTraceLabels()}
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

            {hideInlineComposer && pcOffline && !pcOff ? (
              <p className="mt-auto px-2xs text-caption text-muted-foreground">{m.phone_voice_pc_off()}</p>
            ) : null}

            {pcOff ? (
              <div className="mt-auto flex flex-col gap-xs">
                <PcOffNote compact />
                {hideInlineComposer ? (
                  <p className="px-2xs text-caption text-muted-foreground">{m.chat_pc_off_reason()}</p>
                ) : null}
              </div>
            ) : null}
          </div>

          {!hideInlineComposer ? (
            <div
              ref={composerWrapRef}
              className={`shrink-0 px-sm pt-xs ${mode === 'panel' || isDeskPage ? 'pb-md' : 'pb-chat-bottom'}`}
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
          ) : null}
        </>
      )}
    </RootTag>
  );
}
