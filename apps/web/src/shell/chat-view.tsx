import { useEffect, useEffectEvent, useRef, type ReactNode } from 'react';
import { useLocation } from '@tanstack/react-router';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react';
import { PencilSimpleIcon, XIcon } from '@phosphor-icons/react';
import { AnimatedItem, AnimatedRows } from '../components/animated-list.tsx';
import { PcOffNote } from '../components/pc-off-note.tsx';
import { ChatNotice } from '../components/ui/chat-notice.tsx';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { PromptComposer } from '../components/ui/prompt-composer.tsx';
import { ThinkingTrace } from '../components/ui/thinking-trace.tsx';
import { useIsOn } from '../lib/module-enabled.ts';
import { moduleUIs } from '../lib/modules.ts';
import { formatPeerError, isPeerOfflineError } from '../lib/peer-error.ts';
import { dayDate } from '../lib/day.ts';
import { isTypingTarget } from '../lib/typing-target.ts';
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
import { currentDay, dayAbove } from './chat-days.ts';
import { useStickToBottom } from './use-stick-to-bottom.ts';
import { PhoneTitle } from '../components/phone-title.tsx';
import { Button } from '../components/ui/button.tsx';
import { IconButton } from '../components/ui/button.tsx';

export type ChatViewProps = {
  mode?: 'page' | 'panel' | 'desk-page';
  onClose?: () => void;
  autoFocusReady?: boolean;
  animateEntrance?: boolean;
  tabKey?: string;
  tabDirection?: 1 | -1;
  titleSlot?: ReactNode;
  headerSlot?: ReactNode;
  tabsSlot?: ReactNode;
  contentSlot?: ReactNode;
  hideNewConversation?: boolean;
};

const EASE_OUT = [0.22, 1, 0.36, 1] as const;

function TabBodyLayer({ direction, children }: { direction: 1 | -1; children: ReactNode }) {
  const present = useIsPresent();
  const reduced = useReducedMotion();
  return (
    <motion.div
      data-crossfade-layer=""
      aria-hidden={!present || undefined}
      inert={!present || undefined}
      className="flex min-h-0 flex-1 flex-col [grid-area:1/1]"
      initial={reduced ? { opacity: 0 } : { opacity: 0, x: direction * 8 }}
      animate={reduced ? { opacity: 1 } : { opacity: 1, x: 0 }}
      exit={reduced ? { opacity: 0 } : { opacity: 0, x: direction * -8 }}
      transition={{ duration: reduced ? 0.15 : 0.22, ease: EASE_OUT }}
    >
      {children}
    </motion.div>
  );
}

const dayFormatter = new Intl.DateTimeFormat('it-IT', { weekday: 'long', day: 'numeric', month: 'long' });

function DayLine({ day, today }: { day: string | undefined; today: string }) {
  if (!day) return null;
  return <div className="inbox-when">{day === today ? m.inbox_today() : dayFormatter.format(dayDate(day))}</div>;
}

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
  autoFocusReady = true,
  animateEntrance,
  tabKey,
  tabDirection = 1,
  titleSlot,
  headerSlot,
  tabsSlot,
  contentSlot,
  hideNewConversation = false,
  state,
}: ChatViewProps & { state: AssistantStateValue }) {
  const narrow = useNarrow();
  const reduced = useReducedMotion();
  const isOn = useIsOn();
  const today = currentDay();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useStickToBottom(scrollRef);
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
    claimBarFocus,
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
  const shouldAnimateEntrance = animateEntrance ?? mode === 'panel';

  // The bar can be open again by the time the chat is ready: what is being typed there must not land here.
  const typingElsewhere = useEffectEvent(() => {
    const active = document.activeElement;
    return isTypingTarget(active) && !composerWrapRef.current?.contains(active);
  });

  useEffect(() => {
    if (mode !== 'panel' || !autoFocusReady || composerDisabled || focusedPanelRef.current) return;
    focusedPanelRef.current = true;
    if (!typingElsewhere()) composerWrapRef.current?.querySelector('textarea')?.focus();
  }, [mode, autoFocusReady, composerDisabled]);

  // An open panel leaves the focus to the Assistente page's own chat.
  const behindPage = useLocation().pathname.replace(/\/$/, '') === '/desk/assistant' && mode === 'panel';
  // Every commit: the composer a question from the bar waits for can appear later (tab, route, panel opening).
  useEffect(() => {
    if (behindPage || conversationLoading || (mode === 'panel' && !autoFocusReady)) return;
    const composer = composerWrapRef.current?.querySelector('textarea');
    if (composer && claimBarFocus() && !typingElsewhere()) composer.focus();
  });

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

  const headerContent = (
    <>
      {mode === 'panel' ? (
        (headerSlot ?? <h2 className="text-title text-foreground">{m.assistant_title()}</h2>)
      ) : (
        <>
          {titleSlot ?? <PhoneTitle>{m.assistant_title()}</PhoneTitle>}
          {headerSlot}
        </>
      )}
      <span className="flex items-center">
        {hideNewConversation ? (
          mode === 'page' || isDeskPage ? (
            <span aria-hidden="true" className="size-touch shrink-0" />
          ) : null
        ) : (
          <IconButton
            label={m.chat_new_conversation()}
            disabled={newConversationPending}
            onClick={handleNewConversation}
          >
            <PencilSimpleIcon aria-hidden="true" className="size-icon" />
          </IconButton>
        )}
        {onClose ? (
          <IconButton label={m.assistant_close()} onClick={onClose}>
            <XIcon aria-hidden="true" className="size-icon" />
          </IconButton>
        ) : null}
      </span>
    </>
  );

  const itemMotion = reduced
    ? { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: 0.12, ease: EASE_OUT } }
    : {
        initial: { opacity: 0, y: 8 },
        animate: { opacity: 1, y: 0 },
        transition: { duration: 0.18, ease: EASE_OUT },
      };

  const chatBody = (
    <>
      <motion.div
        ref={stickRef}
        initial={shouldAnimateEntrance ? (reduced ? { opacity: 0 } : { opacity: 0, y: 6 }) : false}
        animate={shouldAnimateEntrance ? { opacity: 1, y: 0 } : undefined}
        transition={
          shouldAnimateEntrance
            ? { duration: reduced ? 0.15 : 0.22, delay: reduced ? 0 : 0.08, ease: EASE_OUT }
            : undefined
        }
        className={`flex min-h-0 flex-1 flex-col gap-md overflow-y-auto px-md pt-sm ${isDeskPage && narrow ? '-mx-md' : ''} ${
          mode === 'panel' || (isDeskPage && !narrow) ? '[scrollbar-gutter:stable]' : ''
        } ${hideInlineComposer ? 'scroll-pb-phone-clear pb-phone-clear' : 'pb-sm'}`}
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
                    <Button
                      variant="secondary"
                      key={chip}
                      disabled={busy || composerDisabled}
                      onClick={() => submitAsk(chip)}
                    >
                      {chip}
                    </Button>
                  ))}
                </div>
              }
            />
          </div>
        ) : null}

        <AnimatedRows>
          {turns.map((turn, index) => (
            <AnimatedItem
              key={turn.id}
              {...itemMotion}
              // A turn answered here was already on screen while it streamed: fading it in would make the answer blink.
              initial={turn.id in extrasByTurnId ? false : itemMotion.initial}
              className="flex flex-col gap-sm"
            >
              <DayLine day={dayAbove(turns, index, today)} today={today} />
              <ChatTurnItem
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
            </AnimatedItem>
          ))}

          {orphanApprovals.map((approval) => (
            <AnimatedItem key={approval.item.id} {...itemMotion} className="flex flex-col gap-sm">
              <ChatApprovalItem
                approval={approval}
                registryByPath={registryByPath}
                onApprove={handleApprove}
                onDeny={handleDeny}
                onExpire={handleExpire}
              />
            </AnimatedItem>
          ))}
        </AnimatedRows>

        {/* Outside AnimatedRows, so it leaves in the same commit that brings the saved turn: never both on the page. */}
        {showPendingAsk && pendingAsk ? (
          <AnimatedItem {...itemMotion} layout={false} className="flex flex-col gap-sm">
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
          </AnimatedItem>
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

        {moduleUIs.map(({ name, chatFooter: Footer }) => (Footer && isOn(name) ? <Footer key={name} /> : null))}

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
      </motion.div>

      {!hideInlineComposer ? (
        <motion.div
          ref={composerWrapRef}
          initial={shouldAnimateEntrance ? (reduced ? { opacity: 0 } : { opacity: 0, y: 6 }) : false}
          animate={shouldAnimateEntrance ? { opacity: 1, y: 0 } : undefined}
          transition={
            shouldAnimateEntrance
              ? { duration: reduced ? 0.15 : 0.22, delay: reduced ? 0 : 0.12, ease: EASE_OUT }
              : undefined
          }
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
        </motion.div>
      ) : null}
    </>
  );

  const activeBody = contentSlot ? <div className="flex min-h-0 flex-1 flex-col">{contentSlot}</div> : chatBody;

  return (
    <RootTag className={rootClassName}>
      {mode === 'panel' ? (
        <motion.header
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: reduced ? 0.15 : 0.2, delay: reduced ? 0 : 0.04 }}
          className={headerClassName}
        >
          {headerContent}
        </motion.header>
      ) : (
        <header className={headerClassName}>{headerContent}</header>
      )}

      {tabsSlot ? <div className={`shrink-0 ${horizontalPad} pb-xs`}>{tabsSlot}</div> : null}

      {tabKey ? (
        <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-1 overflow-hidden">
          <AnimatePresence initial={false}>
            <TabBodyLayer key={tabKey} direction={tabDirection}>
              {activeBody}
            </TabBodyLayer>
          </AnimatePresence>
        </div>
      ) : (
        activeBody
      )}
    </RootTag>
  );
}
