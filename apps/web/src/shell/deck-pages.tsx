import { orderDeck, readDeckOrder } from './deck-order.ts';
import { DeckOrderControls } from './deck-order-controls.tsx';
import { DeckAppearance } from '../theme/deck-appearance.tsx';
import { DeskBackdrop } from './backdrop.tsx';
import { Extraction } from './extraction.tsx';
import { ContentBoundary } from './content-boundary.tsx';
import { useSubscription } from '@trpc/tanstack-react-query';
import { Badge } from '../components/ui/badge.tsx';
import { useIsOn } from '../lib/enabled-modules.ts';
import { useTRPC } from '../lib/trpc.ts';
import { PomodoroTile } from '../modules/pomodoro/deck-tile.tsx';
import { useLayoutEffect, useRef, useState } from 'react';
import { m } from '../paraglide/messages.js';
import { useDeckPages } from './deck-page-config.ts';
import { useJobs } from '../modules/jobs/jobs.tsx';
import { useKeptNote } from '../lib/persist.ts';
import { useConnectionLost } from '../lib/trpc.ts';
import { DeckFrame } from './deck-frame.tsx';
import { AgentConfirmationProvider, AgentConfirmationStacked, useAgentConfirmation } from './agent-confirmation.tsx';
import { DeckPlayer } from '../modules/media/deck-player.tsx';
import { Toaster } from '../components/ui/toast-stack.tsx';

function DeckBottomBar({ onClearance }: { onClearance: (px: number | undefined) => void }) {
  const confirmation = useAgentConfirmation();
  const barRef = useRef<HTMLDivElement>(null);
  const hasConfirmation = confirmation.active !== null;

  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return undefined;
    const measure = () => {
      const height = Math.max(el.offsetHeight, Math.ceil(el.getBoundingClientRect().height));
      if (height === 0) {
        onClearance(undefined);
        return;
      }
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const framePad = el.parentElement ? parseFloat(getComputedStyle(el.parentElement).paddingBottom) || 0 : 0;
      onClearance(Math.ceil(framePad + height + rem * 0.75));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [onClearance]);

  return (
    <div ref={barRef} className="shrink-0">
      {hasConfirmation ? (
        <div className="phone-pill desk-glass flex flex-col border border-glass-border shadow-lg">
          <AgentConfirmationStacked surface={confirmation} />
          <DeckPlayer embedded />
        </div>
      ) : (
        <DeckPlayer />
      )}
    </div>
  );
}

const storageKey = 'hub.deck.page';

/** One page plus the gap after it, the distance between two snap points. */
function pageStride(node: HTMLElement) {
  return node.clientWidth + (parseFloat(getComputedStyle(node).columnGap) || 0);
}

function storedPage(pages: { id: string }[]) {
  try {
    const index = pages.findIndex((page) => page.id === localStorage.getItem(storageKey));
    return Math.max(0, index);
  } catch {
    return 0;
  }
}

/**
 * The deck's pages side by side, one viewport wide each, switched by swiping (CSS scroll snap, no gesture library) or
 * by the dots under the header. Pages off screen are `inert`, so focus and screen readers stay on the one shown.
 */
export function DeckPages() {
  const trpc = useTRPC();
  const runningJobs = useJobs().filter((job) => job.status === 'running').length;
  const connectionLost = useConnectionLost();
  const kept = useKeptNote();
  const isOn = useIsOn();
  // A module that is off has no router: its subscription would only fail.
  const pomodoro = useSubscription(trpc.pomodoro.onState.subscriptionOptions(undefined, { enabled: isOn('pomodoro') }));
  const defaults = useDeckPages();
  const [savedOrder, setSavedOrder] = useState(() => {
    try {
      return readDeckOrder(localStorage.getItem('hub.deck.order'));
    } catch {
      return {};
    }
  });
  const pages = orderDeck(defaults, savedOrder).map((page, index) =>
    page.id.startsWith('overflow-')
      ? { ...page, label: () => m.deck_overflow({ page: page.label(), number: index + 1 }) }
      : page,
  );
  function saveOrder(next: typeof savedOrder) {
    setSavedOrder(next);
    try {
      localStorage.setItem('hub.deck.order', JSON.stringify(next));
    } catch {
      /* Available for this visit. */
    }
  }
  const [activeId, setActiveId] = useState(() => pages[storedPage(pages)]?.id);
  const [bottomOffset, setBottomOffset] = useState<number | undefined>(undefined);
  const active = Math.max(
    0,
    pages.findIndex((page) => page.id === activeId),
  );
  const pageIds = pages.map((page) => page.id).join(',');
  const scroller = useRef<HTMLDivElement>(null);

  // The remembered page is where the deck opens, without an animation; scroll position lives in the DOM.
  useLayoutEffect(() => {
    const node = scroller.current;
    if (node) node.scrollLeft = active * pageStride(node);
    // Restore on page membership changes too, so a removed module cannot leave every page inert.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [pageIds]);

  function onScroll() {
    const node = scroller.current;
    if (!node) return;
    const index = Math.round(node.scrollLeft / pageStride(node));
    if (index === active || !pages[index]) return;
    setActiveId(pages[index].id);
    try {
      localStorage.setItem(storageKey, pages[index].id);
    } catch {
      /* The page still switches; it is just not remembered. */
    }
  }

  function goTo(index: number) {
    const node = scroller.current;
    if (!node) return;
    const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
    node.scrollTo({ left: index * pageStride(node), behavior: smooth ? 'smooth' : 'instant' });
  }

  return (
    <DeckFrame
      status={
        (kept ?? (connectionLost ? m.connection_lost() : null)) || (
          <span className="flex items-center gap-sm">
            {pomodoro.data && pomodoro.data.phase !== 'idle' && pomodoro.data.pausedRemainingMs === null && (
              <button
                type="button"
                aria-label={m.deck_badge_pomodoro()}
                onClick={() => goTo(pages.findIndex((page) => page.tiles.some((tile) => tile.Tile === PomodoroTile)))}
              >
                <Badge dot>{m.pomodoro_title()}</Badge>
              </button>
            )}
            {runningJobs > 0 && (
              <span aria-label={m.jobs_running({ count: runningJobs })}>
                <Badge count={runningJobs} /> {m.jobs_title()}
              </span>
            )}
          </span>
        )
      }
    >
      <DeskBackdrop media={false} />
      <Extraction />
      <AgentConfirmationProvider>
        <Toaster
          position="bottom-center"
          label={m.toast_region()}
          dismissLabel={m.toast_dismiss()}
          bottomOffset={bottomOffset}
        />
        <div className="flex min-h-0 flex-1 flex-col gap-md">
          <nav aria-label={m.deck_pages()} className="flex justify-center gap-3xs">
            {pages.map((page, index) => (
              <button
                key={page.id}
                type="button"
                aria-label={m.deck_page_go({ page: page.label() })}
                aria-current={index === active ? 'page' : undefined}
                onClick={() => goTo(index)}
                className="flex size-touch items-center justify-center"
              >
                <span className="deck-dot size-2xs rounded-full" />
              </button>
            ))}
          </nav>
          <div ref={scroller} onScroll={onScroll} className="deck-pages flex min-h-0 flex-1">
            {pages.map((page, index) => (
              <section
                key={page.id}
                aria-label={page.label()}
                inert={index !== active}
                // Spelled out too: Playwright's role queries (and some screen readers) do not treat inert as hidden.
                aria-hidden={index !== active || undefined}
                // Contain absolutely placed sr-only labels within each offscreen page.
                className="relative flex w-full shrink-0 flex-col gap-xl"
              >
                <div className="deck-tile-grid grid grid-cols-3 gap-xs">
                  {page.tiles.map(({ Tile, id }) => (
                    <ContentBoundary key={id}>
                      <Tile />
                    </ContentBoundary>
                  ))}
                </div>
                {page.id === 'system' && (
                  <div className="flex flex-wrap gap-sm">
                    <DeckAppearance />
                    <DeckOrderControls pages={pages} saved={savedOrder} onChange={saveOrder} />
                  </div>
                )}
                {page.extra && (
                  <ContentBoundary>
                    <page.extra />
                  </ContentBoundary>
                )}
              </section>
            ))}
          </div>
        </div>
        <DeckBottomBar onClearance={setBottomOffset} />
      </AgentConfirmationProvider>
    </DeckFrame>
  );
}
