import { useEffect, useState, type Ref } from 'react';
import { PanelResizeHandle, usePanelResize } from '../components/panel-resize.tsx';
import { LiquidTabs } from '../components/ui/liquid-tabs.tsx';
import * as m from '../paraglide/messages.js';
import { useOptionalAssistantState } from './assistant-state.tsx';
import { ChatView } from './chat-view.tsx';
import { InboxStage } from './inbox-stage.tsx';
import { InboxThread } from './inbox-thread.tsx';
import { InboxView, type InboxItem, type InboxSpecialistInfo } from './inbox-view.tsx';

export type DeskAssistantPanelView = { tab: 'chat' | 'inbox'; writer: string | null };

export type DeskAssistantPanelProps = {
  onClose: () => void;
  view?: DeskAssistantPanelView;
  onViewChange?: (view: DeskAssistantPanelView) => void;
  bottomOffset?: number;
  panelRef?: Ref<HTMLElement>;
  openSettled: boolean;
  contentReady: boolean;
  inboxItems: readonly InboxItem[];
  inboxUnreadCount: number;
  inboxUnreadByWriter?: Readonly<Record<string, number>>;
  inboxLoading?: boolean;
  inboxSpecialists?: readonly InboxSpecialistInfo[];
};

const WIDTH_STORAGE_KEY = 'hub.assistant.width';
const MIN_WIDTH_REM = 22;
const MAX_WIDTH_REM = 48;
const MAX_VIEWPORT_FRACTION = 0.45;
const FALLBACK_WIDTH_REM = 23.333333;

/** Right-side desk drawer combining the assistant conversation and the inbox inside LiquidTabs. */
export function DeskAssistantPanel({
  onClose,
  view,
  onViewChange,
  bottomOffset,
  panelRef,
  openSettled,
  contentReady,
  inboxItems,
  inboxUnreadCount,
  inboxUnreadByWriter,
  inboxLoading = false,
  inboxSpecialists = [],
}: DeskAssistantPanelProps) {
  const resize = usePanelResize({
    storageKey: WIDTH_STORAGE_KEY,
    minRem: MIN_WIDTH_REM,
    maxRem: MAX_WIDTH_REM,
    maxFraction: MAX_VIEWPORT_FRACTION,
    defaultRem: FALLBACK_WIDTH_REM,
    defaultCssVar: '--spacing-assistant-panel',
  });
  const [localTab, setLocalTab] = useState<'chat' | 'inbox'>('chat');
  const [tabDirection, setTabDirection] = useState<1 | -1>(1);
  const [localWriter, setLocalWriter] = useState<string | null>(null);
  const [sliding, setSliding] = useState(false);
  const barAsks = useOptionalAssistantState()?.barAsks ?? 0;
  const [seenBarAsks, setSeenBarAsks] = useState(barAsks);
  if (barAsks !== seenBarAsks) {
    setSeenBarAsks(barAsks);
    setTabDirection(-1);
    setLocalTab('chat');
    setLocalWriter(null);
    setSliding(false);
  }
  const tab = view?.tab ?? localTab;
  const selectedWriter = view?.writer ?? localWriter;

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      onClose();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  function selectWriter(writer: string | null) {
    setSliding(true);
    setLocalWriter(writer);
    onViewChange?.({ tab, writer });
  }

  return (
    <aside
      ref={panelRef}
      aria-label={m.assistant_title()}
      data-assistant-panel
      data-glass={openSettled ? 'true' : undefined}
      data-resize-mode={resize.resizeMode ?? undefined}
      onTransitionEnd={resize.onTransitionEnd}
      style={{
        bottom: bottomOffset,
        width: resize.widthStyle,
      }}
      className="desk-assistant-panel panel-resizable fixed top-xl right-xl bottom-xl z-50 flex w-assistant-panel flex-col overflow-hidden rounded-xl border border-border"
    >
      <PanelResizeHandle {...resize.handleProps} />

      {contentReady ? (
        <InboxStage
          mode="panel"
          writer={tab === 'inbox' ? selectedWriter : null}
          keepThread={tab === 'inbox'}
          sliding={sliding}
          onSlideEnd={() => setSliding(false)}
          list={
            <ChatView
              mode="panel"
              autoFocusReady={openSettled}
              animateEntrance={!openSettled}
              tabKey={tab}
              tabDirection={tabDirection}
              onClose={onClose}
              headerSlot={
                <LiquidTabs
                  label={m.assistant_title()}
                  size="md"
                  value={tab}
                  onValueChange={(next) => {
                    const target = next === 'inbox' ? 'inbox' : 'chat';
                    if (target !== tab) setTabDirection(target === 'inbox' ? 1 : -1);
                    setLocalTab(target);
                    if (target !== 'inbox') {
                      setLocalWriter(null);
                      setSliding(false);
                      onViewChange?.({ tab: target, writer: null });
                    } else {
                      onViewChange?.({ tab: target, writer: selectedWriter });
                    }
                  }}
                  tabs={[
                    { value: 'chat', label: m.chat_tab() },
                    {
                      value: 'inbox',
                      label: m.inbox_tab(),
                      count: inboxUnreadCount > 0 ? inboxUnreadCount : undefined,
                    },
                  ]}
                />
              }
              hideNewConversation={tab === 'inbox'}
              contentSlot={
                tab === 'inbox' ? (
                  <InboxView
                    items={inboxItems}
                    unreadByWriter={inboxUnreadByWriter}
                    isLoading={inboxLoading}
                    onSelectWriter={selectWriter}
                    specialists={inboxSpecialists}
                  />
                ) : undefined
              }
            />
          }
          renderThread={(writer, active) => (
            <InboxThread
              writer={writer}
              items={inboxItems}
              unreadByWriter={inboxUnreadByWriter}
              specialists={inboxSpecialists}
              mode="panel"
              active={active}
              onBack={() => selectWriter(null)}
              onClose={onClose}
            />
          )}
        />
      ) : null}
    </aside>
  );
}
