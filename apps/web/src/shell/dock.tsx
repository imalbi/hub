import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useRouter } from '@tanstack/react-router';
import { CaretDownIcon, DotsThreeIcon, MusicNoteIcon, SparkleIcon } from '@phosphor-icons/react';
import { flushSync } from 'react-dom';
import { m } from '../paraglide/messages.js';
import { Readout } from '../components/readout.tsx';
import { RegistryButton } from '../components/registry-button.tsx';
import { PlayerBar } from '../modules/media/player-bar.tsx';
import { AudioButton } from '../modules/media/audio-button.tsx';
import { Cover } from '../modules/media/controls.tsx';
import { DeskCommandPalette } from './command-palette.tsx';
import { DeskVoice } from './voice.tsx';
import { Ring, useDockItems } from './dock-items.tsx';
import { ProposalReviews, usePendingProposals } from './extraction.tsx';
import { useSlotContent } from './media-dock-slot.tsx';

const chip =
  'flex h-touch shrink-0 cursor-pointer items-center justify-center gap-xs rounded-full px-md text-label text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring';

export function DeskDock({
  mediaSlot,
  onMediaSlot,
}: {
  mediaSlot: HTMLElement | null;
  onMediaSlot: (slot: HTMLElement | null) => void;
}) {
  const { pathname } = useLocation();
  const router = useRouter();
  const mediaPage = pathname === '/desk/media';
  const { items, probes } = useDockItems();
  const { pending } = usePendingProposals();
  const filled = useSlotContent(mediaSlot);
  const [selection, setSelection] = useState({ pathname, id: mediaPage ? 'music' : '' });
  const [handle, setHandle] = useState(false);
  const lastTrigger = useRef<HTMLButtonElement | null>(null);
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const root = document.documentElement;
    const update = () => {
      root.style.setProperty(
        '--spacing-dock-clear',
        `max(var(--spacing-frame-overlap), calc(${element.offsetHeight}px - var(--spacing-frame-overlap)))`,
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--spacing-dock-clear');
    };
  }, []);
  const restore = useRef<HTMLButtonElement>(null);
  const handleButton = useRef<HTMLButtonElement>(null);
  const id = selection.pathname === pathname ? selection.id : mediaPage ? 'music' : '';
  const selected = items.find((item) => item.id === id);
  const expanded = !!selected || (id === 'music' && mediaPage) || id === 'proposals';
  function select(next: string, button: HTMLButtonElement) {
    lastTrigger.current = button;
    setSelection({ pathname, id: id === next ? '' : next });
  }
  function fold() {
    setSelection({ pathname, id: '' });
    lastTrigger.current?.focus();
  }
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && handle) {
        flushSync(() => setHandle(false));
      }
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return;
      if (handle) {
        setHandle(false);
        requestAnimationFrame(() => restore.current?.focus());
      } else if (expanded) {
        setSelection({ pathname, id: '' });
        lastTrigger.current?.focus();
      }
    }
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [handle, expanded, pathname]);
  const summaries = [
    ...items.map((item) => item.summary).filter(Boolean),
    ...(pending.length ? [m.dock_proposals({ count: pending.length })] : []),
  ];
  const name = m.dock_name({ items: summaries.join(', ') || m.dock_idle() });
  return (
    <>
      {probes}
      <aside
        aria-label={name}
        data-desk-dock
        className="pointer-events-none fixed right-xl bottom-dock-bottom left-desk-inset z-40 flex justify-center"
      >
        <div
          ref={body}
          hidden={handle}
          className={`${handle ? 'hidden' : 'flex'} desk-glass pointer-events-auto min-w-0 items-center border p-xs ${expanded ? 'w-5/6 gap-md rounded-xl' : 'gap-2xs rounded-full'}`}
        >
          <div className="flex shrink-0 items-center gap-2xs">
            <DeskCommandPalette compact={expanded} />
            <DeskVoice />
            {mediaPage && !items.some((item) => item.id === 'music') && (
              <button
                type="button"
                className={chip}
                aria-label={m.zone_media()}
                aria-expanded={expanded && id === 'music'}
                onClick={(event) => select('music', event.currentTarget)}
              >
                <MusicNoteIcon className="size-icon" aria-hidden />
                {!expanded && m.zone_media()}
              </button>
            )}
            {items
              .filter((item) => item.id === 'music')
              .map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`${chip} ${id === item.id ? 'bg-primary text-primary-foreground' : ''}`}
                  aria-label={item.title}
                  aria-expanded={expanded && id === item.id}
                  onClick={(event) => select(item.id, event.currentTarget)}
                >
                  <span aria-hidden>
                    <Cover className="size-touch rounded-full" />
                  </span>
                  {!expanded && <span className="max-w-dock-chip truncate">{item.title}</span>}
                </button>
              ))}
            {items
              .filter((item) => item.id === 'pomodoro')
              .map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`${chip} ${id === item.id ? 'bg-primary text-primary-foreground' : ''}`}
                  aria-label={item.title}
                  aria-expanded={expanded && id === item.id}
                  onClick={(event) => select(item.id, event.currentTarget)}
                >
                  {item.icon}
                  {!expanded && <span className="tabular-nums">{item.clock}</span>}
                </button>
              ))}
            {pending.length > 0 && (
              <button
                type="button"
                className={`${chip} ${id === 'proposals' ? 'bg-primary text-primary-foreground' : ''}`}
                aria-label={m.dock_proposals({ count: pending.length })}
                aria-expanded={expanded && id === 'proposals'}
                onClick={(event) => select('proposals', event.currentTarget)}
              >
                <SparkleIcon className="size-icon" aria-hidden />
                <span
                  aria-hidden
                  className="inline-flex h-md min-w-md items-center justify-center rounded-full bg-primary px-2xs text-caption font-medium text-primary-foreground tabular-nums"
                >
                  {pending.length}
                </span>
              </button>
            )}
            {items
              .filter((item) => item.id !== 'music' && item.id !== 'pomodoro')
              .map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`${chip} ${id === item.id ? 'bg-primary text-primary-foreground' : ''}`}
                  aria-label={item.title}
                  aria-expanded={expanded && id === item.id}
                  onClick={(event) => select(item.id, event.currentTarget)}
                >
                  <Ring progress={item.progress} className="size-xl">
                    {item.icon}
                  </Ring>
                  {!expanded && <span className="max-w-dock-chip truncate">{item.title}</span>}
                </button>
              ))}
          </div>
          {expanded && (
            <>
              <span aria-hidden className="self-stretch border-l border-dashed border-border" />
              {id === 'music' ? (
                <div className="flex min-w-0 flex-1 items-center px-sm py-xs">
                  <div ref={onMediaSlot} className={filled ? 'flex min-w-0 flex-1' : 'hidden'} />
                  {!filled && <PlayerBar embedded actions={<AudioButton />} />}
                </div>
              ) : id === 'proposals' ? (
                <ProposalReviews compact />
              ) : (
                selected && (
                  <div className="flex min-w-0 flex-1 items-center gap-md py-xs">
                    <div className="min-w-0 flex-1 pl-md">
                      {selected.clock ? (
                        <div className="flex items-baseline gap-md">
                          <span className="text-label text-muted-foreground">{selected.phase}</span>
                          <Readout>{selected.clock}</Readout>
                        </div>
                      ) : (
                        <>
                          <p className="truncate text-label font-semibold">{selected.title}</p>
                          <p className="text-caption text-muted-foreground">{selected.detail}</p>
                        </>
                      )}
                    </div>
                    {selected.below}
                    {selected.controls}
                    <RegistryButton
                      secondary
                      label={m.dock_open()}
                      action={async () => {
                        router.history.push(selected.href);
                      }}
                    />
                  </div>
                )
              )}
            </>
          )}
          <span aria-hidden className="mx-2xs h-lg border-l border-border" />
          <button
            ref={restore}
            type="button"
            className="flex size-touch shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-ring"
            aria-label={expanded ? m.dock_fold() : m.dock_hide()}
            onClick={() => {
              if (expanded) fold();
              else {
                setHandle(true);
                requestAnimationFrame(() => handleButton.current?.focus());
              }
            }}
          >
            <CaretDownIcon className="size-icon" aria-hidden />
          </button>
        </div>
        {handle && (
          <button
            ref={handleButton}
            type="button"
            aria-label={m.dock_restore({ items: summaries.join(', ') || m.dock_idle() })}
            className="desk-glass pointer-events-auto fixed bottom-0 flex h-md w-3xl items-center justify-center rounded-t-xl border border-b-0 focus-visible:outline-2 focus-visible:outline-ring"
            onClick={() => {
              setHandle(false);
              requestAnimationFrame(() => restore.current?.focus());
            }}
          >
            <DotsThreeIcon className="size-icon" aria-hidden />
          </button>
        )}
      </aside>
    </>
  );
}
