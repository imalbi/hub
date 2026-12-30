import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { SurfaceContext } from './surface-context.ts';
import { IslandContext } from './island-context.ts';
import { useNarrow } from '../lib/use-narrow.ts';
import { createPortal } from 'react-dom';

export const SurfaceScroller = createContext<React.RefObject<HTMLDivElement | null> | null>(null);

export function PageSurface({
  fill = false,
  float = false,
  phoneTop = 'outer',
  island,
  islandEmpty = false,
  reserveIsland = false,
  bar,
  barVisible = true,
  dayLine,
  scrollKey,
  className = '',
  ...rest
}: {
  fill?: boolean;
  float?: boolean;
  /** `inner` skips the outer phone inset so a layer that paints its own background reaches behind the status bar. */
  phoneTop?: 'outer' | 'inner';
  island?: ReactNode;
  /** The island is mounted (its slot must exist for portals) but has nothing to show: it stays hidden. */
  islandEmpty?: boolean;
  /** Keep the desktop island top clearance before late `TabBarActions` portals arrive. */
  reserveIsland?: boolean;
  bar?: ReactNode;
  barVisible?: boolean;
  dayLine?: ReactNode;
  scrollKey?: string;
} & ComponentProps<'div'>) {
  const frame = useContext(IslandContext);
  const setHasIsland = frame?.setHasIsland;
  const narrow = useNarrow();
  const scrolls = !fill && !float;
  const surface = useRef<HTMLDivElement>(null);
  const band = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  useLayoutEffect(() => {
    if (scrollKey !== undefined) surface.current?.scrollTo(0, 0);
  }, [scrollKey]);
  const hasIsland = Boolean(island) && !islandEmpty;
  const frameClear = hasIsland || reserveIsland;
  const hasBand = Boolean(bar) && barVisible;
  useLayoutEffect(() => {
    setHasIsland?.(!narrow && hasIsland);
    return () => setHasIsland?.(false);
  }, [setHasIsland, hasIsland, narrow]);
  useLayoutEffect(() => {
    const element = surface.current;
    const header = band.current;
    if (!element || !scrolls) return;
    const update = () => {
      if (hasBand && header && header.offsetHeight > 0) {
        element.style.setProperty('scroll-padding-top', `${header.offsetHeight}px`);
      } else if (frameClear) {
        element.style.setProperty('scroll-padding-top', 'var(--spacing-frame-clear)');
      } else {
        element.style.removeProperty('scroll-padding-top');
      }
    };
    update();
    if (!header) return;
    const observer = new ResizeObserver(update);
    observer.observe(header);
    return () => observer.disconnect();
  }, [scrolls, frameClear, hasBand]);
  const content = (
    <>
      {bar && (
        <div
          ref={band}
          data-surface-band={hasBand ? '' : undefined}
          data-scrolled={scrolled}
          className={
            !hasBand
              ? 'contents'
              : scrolls
                ? `sticky top-0 z-20 shrink-0 ${narrow ? 'bg-background py-sm' : `bg-surface pb-lg ${frameClear ? 'pt-frame-clear' : 'pt-lg'}`}`
                : 'shrink-0'
          }
        >
          {bar}
          {hasBand && scrolls && scrolled && (
            <div aria-hidden className="absolute inset-x-0 bottom-0 border-b border-border" />
          )}
        </div>
      )}
      {dayLine && <div className="shrink-0 pb-xl">{dayLine}</div>}
      <div className={`${scrolls ? 'shrink-0' : 'min-h-0'} flex flex-1 flex-col ${className}`} {...rest} />
    </>
  );
  if (narrow) {
    return (
      <SurfaceContext value>
        <SurfaceScroller value={surface}>
          <div className={`relative flex min-h-0 flex-1 flex-col ${phoneTop === 'outer' ? 'pt-phone-top' : ''}`}>
            {island && (
              <div
                hidden={islandEmpty}
                className="flex shrink-0 flex-wrap items-center gap-xs px-md pt-xs pb-xs empty:hidden"
              >
                {island}
              </div>
            )}
            <div
              ref={scrolls ? undefined : surface}
              data-page-surface
              className={`relative flex min-h-0 flex-1 flex-col ${float ? '' : 'overflow-hidden'} ${scrolls ? '' : fill ? `px-md ${hasIsland && !hasBand ? 'pt-xs' : ''}` : 'gap-md px-md'}`}
            >
              {scrolls ? (
                <div
                  ref={surface}
                  data-page-scroller
                  onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
                  className={`flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-md pb-phone-clear ${hasBand ? 'gap-0 pt-0' : 'gap-md pt-xs'}`}
                >
                  {content}
                </div>
              ) : (
                content
              )}
            </div>
          </div>
        </SurfaceScroller>
      </SurfaceContext>
    );
  }
  return (
    <SurfaceContext value>
      <SurfaceScroller value={surface}>
        {/* Every page keeps the island's room, so the frame's top edge does not move between pages with and without one. */}
        <div className="relative flex min-h-0 flex-1 flex-col pt-frame-overlap">
          {frame?.island && island && createPortal(island, frame.island)}
          <div
            ref={scrolls ? undefined : surface}
            data-page-surface
            // Chromium needs clip-path only on scrolling surfaces to clip the scrollbar (step 75).
            // A scrolling surface clears the dock inside its scroller, so content runs to the bottom edge.
            className={`relative mb-3xl ${scrolls ? '' : float ? 'pb-0' : 'pb-dock-clear'} ${float ? '' : 'overflow-hidden'} flex min-h-0 flex-1 flex-col rounded-xl border border-border bg-surface ${scrolls ? '[clip-path:inset(0_round_var(--radius-xl))]' : `gap-lg p-lg ${frameClear ? 'pt-frame-clear' : ''}`}`}
          >
            {scrolls ? (
              <div
                ref={surface}
                data-page-scroller
                data-has-island={hasIsland ? '' : undefined}
                onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
                className={`flex min-h-0 flex-1 [scrollbar-gutter:stable] flex-col overflow-y-auto overscroll-contain bg-surface p-lg pb-dock-fade ${hasBand ? 'gap-0 pt-0' : `gap-lg ${frameClear ? 'pt-frame-clear' : ''}`} `}
              >
                {content}
              </div>
            ) : (
              content
            )}
          </div>
        </div>
      </SurfaceScroller>
    </SurfaceContext>
  );
}
