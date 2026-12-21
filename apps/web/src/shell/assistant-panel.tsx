import { useEffect, useState } from 'react';
import { LiquidTabs } from '../components/ui/liquid-tabs.tsx';
import * as m from '../paraglide/messages.js';
import { ChatView } from './chat-view.tsx';
import { InboxThread } from './inbox-thread.tsx';
import { InboxView, type InboxItem, type InboxSpecialistInfo } from './inbox-view.tsx';

export type DeskAssistantPanelProps = {
  onClose: () => void;
  inboxItems: readonly InboxItem[];
  inboxUnreadCount: number;
  inboxUnreadByWriter?: Readonly<Record<string, number>>;
  inboxLoading?: boolean;
  inboxSpecialists?: readonly InboxSpecialistInfo[];
};

/** Right-side desk drawer combining the assistant conversation and the inbox inside LiquidTabs. */
export function DeskAssistantPanel({
  onClose,
  inboxItems,
  inboxUnreadCount,
  inboxUnreadByWriter,
  inboxLoading = false,
  inboxSpecialists = [],
}: DeskAssistantPanelProps) {
  const [tab, setTab] = useState<'chat' | 'inbox'>('chat');
  const [selectedWriter, setSelectedWriter] = useState<string | null>(null);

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

  const showingThread = tab === 'inbox' && selectedWriter !== null;

  return (
    <aside
      aria-label={m.assistant_title()}
      data-assistant-panel
      className="desk-glass fixed top-xl right-xl bottom-xl z-50 flex w-assistant-panel flex-col overflow-hidden rounded-xl border border-border"
    >
      {showingThread ? (
        <InboxThread
          writer={selectedWriter}
          items={inboxItems}
          unreadByWriter={inboxUnreadByWriter}
          specialists={inboxSpecialists}
          mode="panel"
          onBack={() => setSelectedWriter(null)}
          onClose={onClose}
        />
      ) : (
        <ChatView
          mode="panel"
          onClose={onClose}
          headerSlot={
            <LiquidTabs
              label={m.assistant_title()}
              size="md"
              value={tab}
              onValueChange={(next) => {
                setTab(next === 'inbox' ? 'inbox' : 'chat');
                if (next !== 'inbox') setSelectedWriter(null);
              }}
              tabs={[
                { value: 'chat', label: m.chat_tab() },
                { value: 'inbox', label: m.inbox_tab(), count: inboxUnreadCount > 0 ? inboxUnreadCount : undefined },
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
                onSelectWriter={setSelectedWriter}
                specialists={inboxSpecialists}
              />
            ) : undefined
          }
        />
      )}
    </aside>
  );
}
