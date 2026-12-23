import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useSubscription } from '@trpc/tanstack-react-query';
import { LiquidTabs } from '../components/ui/liquid-tabs.tsx';
import { useTRPC } from '../lib/trpc.ts';
import { useNarrow } from '../lib/use-narrow.ts';
import { z } from '../lib/zod-csp.ts';
import { m } from '../paraglide/messages.js';
import { ChatHubMenu } from '../shell/chat-push-control.tsx';
import { ChatView } from '../shell/chat-view.tsx';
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
  const narrow = useNarrow();
  const trpc = useTRPC();
  const inboxState = useSubscription(trpc.inbox.onState.subscriptionOptions());
  const unreadCount = inboxState.data?.unreadCount ?? 0;
  const unreadByWriter = inboxState.data?.unreadByWriter;
  const items = inboxState.data?.items ?? [];
  const specialists = inboxState.data?.specialists ?? [];

  if (selectedWriter !== null) {
    return (
      <div data-fill className={PAGE_CLASS}>
        <PageSurface fill>
          <InboxThread
            writer={selectedWriter}
            items={items}
            unreadByWriter={unreadByWriter}
            specialists={specialists}
            mode={narrow ? 'phone' : 'desk-page'}
            onBack={() =>
              void navigate({
                to: '/desk/assistant',
                search: { tab: 'inbox' },
              })
            }
          />
        </PageSurface>
      </div>
    );
  }

  return (
    <div data-fill className={PAGE_CLASS}>
      <PageSurface fill>
        <ChatView
          mode="desk-page"
          titleSlot={<ChatHubMenu />}
          tabsSlot={
            <LiquidTabs
              label={m.inbox_tabs_label()}
              size="md"
              block={narrow}
              value={tab}
              onValueChange={(next) => {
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
                onSelectWriter={(writer) =>
                  void navigate({
                    to: '/desk/assistant',
                    search: { tab: 'inbox', writer },
                  })
                }
                specialists={specialists}
                insetBottom={narrow}
              />
            ) : undefined
          }
        />
      </PageSurface>
    </div>
  );
}
