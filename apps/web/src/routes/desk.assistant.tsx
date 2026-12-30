import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router';
import { useSubscription } from '@trpc/tanstack-react-query';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { LiquidTabs } from '../components/ui/liquid-tabs.tsx';
import { useTRPC } from '../lib/trpc.ts';
import { useNarrow } from '../lib/use-narrow.ts';
import { z } from '../lib/zod-csp.ts';
import { m } from '../paraglide/messages.js';
import { ChatView } from '../shell/chat-view.tsx';
import { InboxStage } from '../shell/inbox-stage.tsx';
import { InboxThread } from '../shell/inbox-thread.tsx';
import { InboxView } from '../shell/inbox-view.tsx';
import { PageSurface } from '../shell/page-surface.tsx';

const assistantSearch = z.object({
  tab: z.enum(['chat', 'inbox']).optional().catch(undefined),
  writer: z.string().trim().min(1).optional().catch(undefined),
});

export const Route = createFileRoute('/desk/assistant')({
  validateSearch: assistantSearch,
  component: DeskAssistantPage,
});

// The desk frame is a 12 column grid: without the span the page is one column wide.
const PAGE_CLASS = 'col-span-12 flex h-full min-h-0 flex-col';

function DeskAssistantPage() {
  const { tab: rawTab, writer: rawWriter } = Route.useSearch();
  const tab = rawTab === 'inbox' ? 'inbox' : 'chat';
  const selectedWriter = tab === 'inbox' ? (rawWriter ?? null) : null;
  const navigate = useNavigate();
  const router = useRouter();
  const narrow = useNarrow();
  const trpc = useTRPC();
  const inboxState = useSubscription(trpc.inbox.onState.subscriptionOptions());
  const unreadCount = inboxState.data?.unreadCount ?? 0;
  const unreadByWriter = inboxState.data?.unreadByWriter;
  const items = inboxState.data?.items ?? [];
  const specialists = inboxState.data?.specialists ?? [];

  const [sliding, setSliding] = useState(false);
  // The list is the previous history entry only when the thread was opened from it.
  const fromListRef = useRef(false);
  const ownBackRef = useRef(false);

  useEffect(() => {
    function onPopState() {
      if (ownBackRef.current) {
        ownBackRef.current = false;
        return;
      }
      fromListRef.current = false;
      // Flush in capture phase before the router listener commits, so browser back never starts a slide frame.
      flushSync(() => setSliding(false));
    }
    window.addEventListener('popstate', onPopState, true);
    return () => window.removeEventListener('popstate', onPopState, true);
  }, []);

  function handleSelectWriter(writer: string) {
    fromListRef.current = true;
    setSliding(true);
    void navigate({
      to: '/desk/assistant',
      search: { tab: 'inbox', writer },
    });
  }

  function handleBack() {
    setSliding(true);
    if (fromListRef.current) {
      fromListRef.current = false;
      ownBackRef.current = true;
      router.history.back();
      return;
    }
    void navigate({
      to: '/desk/assistant',
      search: { tab: 'inbox' },
      replace: true,
    });
  }

  return (
    <div data-fill className={PAGE_CLASS}>
      <PageSurface fill phoneTop="inner">
        <InboxStage
          mode={narrow ? 'phone' : 'desk-page'}
          writer={selectedWriter}
          keepThread={tab === 'inbox'}
          sliding={sliding}
          onSlideEnd={() => setSliding(false)}
          list={
            <ChatView
              mode="desk-page"
              titleSlot={<h1 className="m-0 flex h-touch items-center text-label text-foreground">{m.chat_title()}</h1>}
              tabsSlot={
                <LiquidTabs
                  label={m.inbox_tabs_label()}
                  size="md"
                  block={narrow}
                  value={tab}
                  onValueChange={(next) => {
                    fromListRef.current = false;
                    setSliding(false);
                    void navigate({
                      to: '/desk/assistant',
                      search: next === 'inbox' ? { tab: 'inbox' } : {},
                      replace: true,
                    });
                  }}
                  tabs={[
                    { value: 'chat', label: m.chat_tab() },
                    { value: 'inbox', label: m.inbox_tab(), count: unreadCount > 0 ? unreadCount : undefined },
                  ]}
                />
              }
              hideNewConversation={tab === 'inbox'}
              contentSlot={
                tab === 'inbox' ? (
                  <InboxView
                    items={items}
                    unreadByWriter={unreadByWriter}
                    isLoading={inboxState.data === undefined}
                    onSelectWriter={handleSelectWriter}
                    specialists={specialists}
                    insetBottom={narrow}
                  />
                ) : undefined
              }
            />
          }
          renderThread={(writer, active) => (
            <InboxThread
              writer={writer}
              items={items}
              unreadByWriter={unreadByWriter}
              specialists={specialists}
              mode={narrow ? 'phone' : 'desk-page'}
              active={active}
              onBack={handleBack}
            />
          )}
        />
      </PageSurface>
    </div>
  );
}
