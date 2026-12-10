import { useEffect } from 'react';
import * as m from '../paraglide/messages.js';
import { ChatView } from './chat-view.tsx';

export function DeskAssistantPanel({ onClose }: { onClose: () => void }) {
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
      <ChatView mode="panel" onClose={onClose} />
    </aside>
  );
}
