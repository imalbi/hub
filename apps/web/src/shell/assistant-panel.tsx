import { useEffect, useState } from 'react';
import { LiquidTabs } from '../components/ui/liquid-tabs.tsx';
import * as m from '../paraglide/messages.js';
import { ChatView } from './chat-view.tsx';
import { InboxView, type InboxItem } from './inbox-view.tsx';

export type DeskAssistantPanelProps = {
  onClose: () => void;
  inboxItems: readonly InboxItem[];
  inboxUnreadCount: number;
  inboxLoading?: boolean;
};

export function DeskAssistantPanel({
  onClose,
  inboxItems,
  inboxUnreadCount,
  inboxLoading = false,
}: DeskAssistantPanelProps) {
  const [tab, setTab] = useState<'chat' | 'inbox'>('chat');

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape') return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <aside
      aria-label={m.assistant_title()}
      data-assistant-panel
      className="desk-glass fixed top-xl right-xl bottom-xl z-50 flex w-assistant-panel flex-col overflow-hidden rounded-xl border border-border"
    >
      <ChatView
        mode="panel"
        onClose={onClose}
        headerSlot={
          <LiquidTabs
            label={m.assistant_title()}
            size="md"
            value={tab}
            onValueChange={(next) => setTab(next === 'inbox' ? 'inbox' : 'chat')}
            tabs={[
              { value: 'chat', label: m.chat_tab() },
              { value: 'inbox', label: m.inbox_tab(), count: inboxUnreadCount > 0 ? inboxUnreadCount : undefined },
            ]}
          />
        }
        hideNewConversation={tab === 'inbox'}
        contentSlot={
          tab === 'inbox' ? <InboxView items={inboxItems} isLoading={inboxLoading} onNavigate={onClose} /> : undefined
        }
      />
    </aside>
  );
}
