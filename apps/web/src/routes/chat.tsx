import { useState } from 'react';
import { createFileRoute, Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { ChatNotice } from '../components/ui/chat-notice.tsx';
import { LiquidTabs } from '../components/ui/liquid-tabs.tsx';
import { Toaster } from '../components/ui/toast-stack.tsx';
import { useToken } from '../lib/auth.ts';
import { useTRPC } from '../lib/trpc.ts';
import { PairingScreen } from '../modules/devices/pairing-screen.tsx';
import { m } from '../paraglide/messages.js';
import { getChatNoticeLabels } from '../shell/chat-parts.tsx';
import { ChatPushControl } from '../shell/chat-push-control.tsx';
import { ChatView } from '../shell/chat-view.tsx';
import { DeckFrame } from '../shell/deck-frame.tsx';
import { InboxView } from '../shell/inbox-view.tsx';
import { useLayout } from '../shell/use-layout.ts';
import { ThemeProvider } from '../theme/theme.tsx';

export const Route = createFileRoute('/chat')({ component: ChatRoute });

function ChatRoute() {
  useLayout('chat');
  const token = useToken();
  const trpc = useTRPC();
  const session = useQuery(trpc.pairing.session.queryOptions());

  if (session.isPending && !token) return null;

  const isLoopback = session.data?.kind === 'loopback';
  const isOwnerDevice = session.data?.kind === 'device' && session.data.scope === 'owner-desk';
  const isDeckDevice = session.data?.kind === 'device' && session.data.scope !== 'owner-desk';
  const isUnpaired =
    session.data?.kind === 'anonymous' ||
    (!token && Boolean(session.data) && !isLoopback && !isOwnerDevice && !isDeckDevice);

  return (
    <ThemeProvider remote={Boolean(token || isLoopback)} defaultBackdrop="plain">
      {isUnpaired ? (
        <PairingScreen variant="chat" />
      ) : isDeckDevice ? (
        <DeckForbiddenNotice />
      ) : session.isPending ? null : (
        <ChatAndInboxPage />
      )}
      <Toaster position="bottom-center" label={m.toast_region()} dismissLabel={m.toast_dismiss()} />
    </ThemeProvider>
  );
}

function ChatAndInboxPage() {
  const trpc = useTRPC();
  const [tab, setTab] = useState<'chat' | 'inbox'>('chat');
  const inboxState = useSubscription(trpc.inbox.onState.subscriptionOptions());
  const unreadCount = inboxState.data?.unreadCount ?? 0;
  const items = inboxState.data?.items ?? [];

  return (
    <ChatView
      headerSlot={
        <LiquidTabs
          label={m.inbox_tabs_label()}
          size="md"
          value={tab}
          onValueChange={(next) => setTab(next === 'inbox' ? 'inbox' : 'chat')}
          tabs={[
            { value: 'chat', label: m.chat_tab() },
            { value: 'inbox', label: m.inbox_tab(), count: unreadCount > 0 ? unreadCount : undefined },
          ]}
        />
      }
      hideNewConversation={tab === 'inbox'}
      subHeaderSlot={<ChatPushControl />}
      contentSlot={tab === 'inbox' ? <InboxView items={items} isLoading={inboxState.data === undefined} /> : undefined}
    />
  );
}

function DeckForbiddenNotice() {
  return (
    <DeckFrame>
      <main className="flex flex-1 flex-col justify-center gap-md">
        <ChatNotice
          kind="error"
          title={m.chat_deck_forbidden_title()}
          description={m.chat_deck_forbidden_description()}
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
