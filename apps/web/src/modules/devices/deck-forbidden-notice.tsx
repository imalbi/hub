import { Link } from '@tanstack/react-router';
import { ChatNotice } from '../../components/ui/chat-notice.tsx';
import { m } from '../../paraglide/messages.js';
import { getChatNoticeLabels } from '../../shell/chat-parts.tsx';
import { DeckFrame } from '../../shell/deck-frame.tsx';

export function DeckForbiddenNotice({ description = m.chat_deck_forbidden_description() }: { description?: string }) {
  return (
    <DeckFrame>
      <main className="flex flex-1 flex-col justify-center gap-md">
        <ChatNotice
          kind="error"
          title={m.chat_deck_forbidden_title()}
          description={description}
          labels={getChatNoticeLabels()}
        />
        <Link
          to="/deck"
          className="inline-flex min-h-touch items-center justify-center self-start rounded-full border border-border bg-surface px-lg text-label text-foreground hover:bg-muted focus-visible:outline focus-visible:outline-accent"
        >
          {m.chat_deck_open_deck()}
        </Link>
      </main>
    </DeckFrame>
  );
}
