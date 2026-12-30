import { useHotkeys } from '@tanstack/react-hotkeys';
import { shortcutGroups } from '../lib/shortcut-groups.ts';
import { useEffect, useEffectEvent, useRef, useState, type Ref } from 'react';
import { useLocation, useRouter } from '@tanstack/react-router';
import {
  CaretDownIcon,
  CircleNotchIcon,
  DotsThreeIcon,
  MagnifyingGlassIcon,
  MusicNoteIcon,
  SparkleIcon,
} from '@phosphor-icons/react';
import { flushSync } from 'react-dom';
import { m } from '../paraglide/messages.js';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { Readout } from '../components/readout.tsx';
import { ProgressBar } from '../components/progress-bar.tsx';
import { RegistryButton } from '../components/registry-button.tsx';
import { Kbd } from '../components/ui/kbd.tsx';
import { NumberRoll } from '../components/ui/number-roll.tsx';
import { INTERACTION_PRESS, useInteractionReducedMotion } from '../components/ui/ui-interaction-motion.ts';
import {
  AgentConfirmationDockDetails,
  AgentConfirmationDockRow,
  AgentConfirmationStacked,
  useAgentConfirmation,
} from './agent-confirmation.tsx';
import { useOptionalAssistantState, type AssistantBackgroundStatus } from './assistant-state.tsx';
import { useIsOn, useLiveModuleUIs } from '../lib/enabled-modules.ts';
import { useModuleOffline } from '../lib/node-state.ts';
import { PlayerBar } from '../modules/media/player-bar.tsx';
import { AudioButton } from '../modules/media/audio-button.tsx';
import { Cover } from '../modules/media/controls.tsx';
import { isDialogOpen, isTypingTarget } from '../lib/typing-target.ts';
import { DeskCommandPalette } from './command-palette.tsx';
import { DeskVoiceBar, DeskVoiceTrigger, useDeskVoice } from './voice.tsx';
import { Ring, useDockItems } from './dock-items.tsx';
import { DockChip, PhasePing, useDockTransition } from './dock-chip.tsx';
import { ProposalReviews, usePendingProposals } from './extraction.tsx';
import { useSlotContent } from './media-dock-slot.tsx';

function restoreFocus(target: HTMLElement | null, fallback: { current: HTMLButtonElement | null }) {
  requestAnimationFrame(() => {
    if (target && target !== document.body && target.isConnected) {
      target.focus({ preventScroll: true });
    } else {
      fallback.current?.focus({ preventScroll: true });
    }
  });
}

function DockSeparator({ spaced = false }: { spaced?: boolean }) {
  return (
    <div className={`flex h-touch shrink-0 items-center ${spaced ? 'mx-2xs' : ''}`}>
      <span aria-hidden className="h-lg border-l border-border" />
    </div>
  );
}

function AssistantDockChip({
  assistantOpen,
  assistantStatus,
  assistantUnreadCount,
  assistantChipRef,
  expanded,
  reduced,
  onToggle,
}: {
  assistantOpen: boolean;
  assistantStatus: AssistantBackgroundStatus;
  assistantUnreadCount?: number;
  assistantChipRef?: Ref<HTMLButtonElement>;
  expanded: boolean;
  reduced: boolean;
  onToggle: () => void;
}) {
  const chipState = !assistantOpen ? assistantStatus : 'idle';
  const statusLabel =
    chipState === 'streaming'
      ? `${m.assistant_title()}, ${m.phone_assistant_running()}`
      : chipState === 'ready'
        ? `${m.assistant_title()}, ${m.phone_assistant_ready()}`
        : m.assistant_title();
  const label =
    assistantUnreadCount && assistantUnreadCount > 0
      ? `${statusLabel}, ${m.assistant_unread_label({ count: assistantUnreadCount })}`
      : statusLabel;
  const text =
    chipState === 'streaming'
      ? m.phone_assistant_running()
      : chipState === 'ready'
        ? m.phone_assistant_ready()
        : m.assistant_title();
  const icon =
    chipState === 'streaming' ? (
      <CircleNotchIcon
        className={reduced ? 'size-icon-sm shrink-0' : 'size-icon-sm shrink-0 animate-spin'}
        aria-hidden
      />
    ) : (
      <SparkleIcon className={`size-icon-sm shrink-0 ${chipState === 'ready' ? 'text-primary' : ''}`} aria-hidden />
    );
  return (
    <button
      // raw-button: a folding dock chip with its own look
      ref={assistantChipRef}
      type="button"
      className={`inline-flex h-touch shrink-0 origin-bottom cursor-pointer items-center justify-center rounded-full px-md text-label transition-colors focus-visible:outline-2 focus-visible:outline-ring ${INTERACTION_PRESS} ${
        assistantOpen
          ? 'bg-primary text-primary-foreground'
          : 'text-muted-foreground hover:bg-muted hover:text-foreground'
      }`}
      aria-label={label}
      aria-expanded={assistantOpen}
      onClick={onToggle}
    >
      {icon}
      <span aria-hidden className="dock-chip-label" data-folded={expanded ? '' : undefined}>
        {text}
      </span>
      {assistantUnreadCount !== undefined && assistantUnreadCount > 0 && (
        <span
          aria-hidden
          className={`ml-xs inline-flex h-md min-w-md items-center justify-center rounded-full px-2xs text-caption font-medium tabular-nums transition-colors ${
            assistantOpen ? 'bg-primary-foreground text-primary' : 'bg-primary text-primary-foreground'
          }`}
        >
          <NumberRoll value={assistantUnreadCount} duration={300} />
        </span>
      )}
    </button>
  );
}

export function DeskDock({
  mediaSlot,
  onMediaSlot,
  onClearance,
  assistantOpen = false,
  onToggleAssistant,
  onOpenAssistant,
  assistantChipRef,
  assistantUnreadCount,
}: {
  mediaSlot: HTMLElement | null;
  onMediaSlot: (slot: HTMLElement | null) => void;
  onClearance?: (px: number) => void;
  assistantOpen?: boolean;
  onToggleAssistant?: () => void;
  onOpenAssistant?: () => void;
  assistantChipRef?: Ref<HTMLButtonElement>;
  assistantUnreadCount?: number;
}) {
  const { pathname } = useLocation();
  const router = useRouter();
  const isOn = useIsOn();
  const hasMediaSection = useLiveModuleUIs().some((ui) => ui.sections?.some((s) => s.zone === 'media'));
  const mediaOffline = useModuleOffline('media');
  // Without a media zone module the page itself hosts the large player, so the dock stays resting until clicked.
  const mediaPage = pathname === '/desk/media' && isOn('media') && !mediaOffline && hasMediaSection;
  const { items, probes } = useDockItems();
  const { pending } = usePendingProposals();
  const filled = useSlotContent(mediaSlot);
  // Nothing chosen yet: `mediaPage` can still change while the list of active modules loads.
  const [selection, setSelection] = useState({ pathname: '', id: '' });
  const [handle, setHandle] = useState(false);
  const confirmation = useAgentConfirmation();
  const hasConfirmation = confirmation.active !== null;
  const dockHidden = handle && !hasConfirmation;
  const assistantStatus = useOptionalAssistantState()?.backgroundStatus ?? 'idle';
  const reduced = useInteractionReducedMotion();
  const lastTrigger = useRef<HTMLElement | null>(null);
  const askedFromBar = useRef(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const voiceButton = useRef<HTMLButtonElement>(null);
  const restore = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const handleButton = useRef<HTMLButtonElement>(null);
  const id = selection.pathname === pathname || selection.id === 'voice' ? selection.id : mediaPage ? 'music' : '';
  const selected = items.find((item) => item.id === id);
  const searchOpen = id === 'search' || id === 'proposals';
  const voiceSelected = id === 'voice';
  const voice = useDeskVoice({
    open: voiceSelected,
    onOpen: openVoicePanel,
    onClose: closeVoicePanel,
    onOpenAssistant,
  });
  const voiceOpen = voiceSelected && voice.enabled;
  const expanded = !!selected || (id === 'music' && mediaPage) || searchOpen || voiceOpen;
  const dockExpanded = expanded || hasConfirmation;
  const [jump, setJump] = useState(1);
  function openVoicePanel() {
    if (handle) {
      flushSync(() => setHandle(false));
    }
    if (id !== 'voice') {
      lastTrigger.current = voiceButton.current ?? lastTrigger.current;
    }
    setSelection({ pathname, id: 'voice' });
  }
  function closeVoicePanel(shouldRestoreFocus: boolean) {
    setSelection({ pathname, id: '' });
    if (shouldRestoreFocus) restoreFocus(lastTrigger.current, searchButton);
  }
  function select(next: string, button: HTMLButtonElement) {
    // The highlight slides from the open chip to this one: the farther, the longer (see highlightDuration).
    const from = id ? lastTrigger.current : null;
    setJump(
      from
        ? Math.abs(button.getBoundingClientRect().left - from.getBoundingClientRect().left) / button.offsetHeight
        : 1,
    );
    lastTrigger.current = button;
    setSelection({ pathname, id: id === next ? '' : next });
  }
  function fold() {
    setSelection({ pathname, id: '' });
    restoreFocus(lastTrigger.current, searchButton);
  }
  useEffect(() => {
    if (!onClearance) return;
    const el = panel.current;
    const aside = el?.parentElement;
    if (!el || !aside) return;
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      // 2.125rem: the collapsed handle's height; 0.75rem: the gap between the dock and a toast.
      if (dockHidden) {
        onClearance(Math.ceil(rem * 2.125));
        return;
      }
      const bottom = parseFloat(getComputedStyle(aside).bottom) || 0;
      const height = Math.max(el.offsetHeight, Math.ceil(el.getBoundingClientRect().height));
      onClearance(Math.ceil(bottom + height + rem * 0.75));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener('resize', measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [dockHidden, onClearance]);
  // In the capture phase: the palette opens before whatever has the focus reads the keys.
  const toggleSearch = (event: KeyboardEvent) => {
    if (document.querySelector('dialog[open]')) return;
    event.preventDefault();
    if (handle) {
      flushSync(() => setHandle(false));
    }
    if (searchOpen) {
      setSelection({ pathname, id: '' });
      restoreFocus(lastTrigger.current, searchButton);
    } else {
      lastTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setSelection({ pathname, id: 'search' });
    }
  };
  useHotkeys(
    [
      {
        hotkey: 'Control+K',
        callback: toggleSearch,
        options: { meta: { name: m.shortcut_palette(), group: shortcutGroups.everywhere() } },
      },
      { hotkey: 'Meta+K', callback: toggleSearch },
    ],
    { capture: true, ignoreInputs: false },
  );
  // Motion sets visibility back on its next frame; focus() on a still hidden button is a no-op, so show it first.
  function showAndFocus() {
    panel.current?.style.setProperty('visibility', 'visible');
    restore.current?.focus();
  }
  const focusAfterUnfold = useEffectEvent(() => {
    requestAnimationFrame(showAndFocus);
  });
  const dismissVoice = useEffectEvent(() => {
    voice.dismiss();
  });
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || assistantOpen || isDialogOpen()) {
        return;
      }
      if (voiceOpen && isTypingTarget(event.target)) return;
      if (dockHidden) {
        event.preventDefault();
        setHandle(false);
        focusAfterUnfold();
      } else if (voiceOpen && !hasConfirmation) {
        event.preventDefault();
        dismissVoice();
      } else if (expanded && !searchOpen && !hasConfirmation) {
        event.preventDefault();
        setSelection({ pathname, id: '' });
        restoreFocus(lastTrigger.current, searchButton);
      }
    }
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [assistantOpen, dockHidden, expanded, hasConfirmation, searchOpen, voiceOpen, pathname]);
  const summaries = [
    ...items.map((item) => item.summary).filter(Boolean),
    ...(voice.busy && voice.summary ? [voice.summary] : []),
    ...(pending.length ? [m.dock_proposals({ count: pending.length })] : []),
  ];
  const name = m.dock_name({ items: summaries.join(', ') || m.dock_idle() });
  const transition = useDockTransition();
  const music = items.find((item) => item.id === 'music');
  const others = items.filter((item) => item.id !== 'music' && item.id !== 'pomodoro');
  const chipCount =
    Number(mediaPage && !music) +
    Number(!!music) +
    Number(items.some((item) => item.id === 'pomodoro')) +
    Number(pending.length > 0) +
    others.length;
  // Owner: with several chips only the open one is titled; the Pomodoro clock is data, so it stays.
  const titleFolded = dockExpanded || chipCount > 1;
  return (
    // Reduced motion: every Motion transition here is instant (useDockTransition); the desk-wide CSS rule stops the CSS ones.
    <MotionConfig reducedMotion="user">
      {probes}
      <aside
        aria-label={name}
        data-desk-dock
        className="pointer-events-none fixed right-xl bottom-dock-bottom left-desk-inset z-40 flex justify-center"
      >
        <motion.div
          ref={panel}
          inert={dockHidden}
          initial={false}
          animate={
            dockHidden
              ? { y: '130%', opacity: 0, transitionEnd: { visibility: 'hidden' } }
              : { y: 0, opacity: 1, visibility: 'visible' }
          }
          transition={transition}
          data-expanded={dockExpanded ? '' : undefined}
          className={`desk-dock desk-glass pointer-events-auto flex min-w-0 flex-col border p-xs ${dockExpanded ? (voiceOpen && !hasConfirmation ? 'w-5/6 max-w-dock-voice' : 'w-5/6') : 'w-auto'}`}
        >
          {hasConfirmation && searchOpen && (
            <div className="mb-xs border-b border-dashed border-border pb-xs">
              <AgentConfirmationStacked surface={confirmation} compact />
            </div>
          )}
          {!searchOpen && <AgentConfirmationDockDetails surface={confirmation} />}
          <div
            className={`flex min-w-0 ${searchOpen ? 'items-start' : 'items-center'} ${dockExpanded ? 'gap-md' : 'gap-2xs'}`}
          >
            <div className="flex shrink-0 items-center gap-2xs">
              {!searchOpen && (
                <button
                  // raw-button: a folding dock chip with its own look
                  ref={searchButton}
                  type="button"
                  className={`inline-flex h-touch shrink-0 cursor-pointer items-center rounded-full border text-label text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring ${INTERACTION_PRESS} ${
                    dockExpanded ? 'border-transparent px-md hover:bg-muted' : 'border-border bg-surface pr-xs pl-sm'
                  }`}
                  aria-label={m.palette_open()}
                  aria-expanded={false}
                  aria-keyshortcuts="Control+k Meta+k"
                  onClick={(event) => select('search', event.currentTarget)}
                >
                  <MagnifyingGlassIcon
                    className={`${dockExpanded ? 'size-icon' : 'size-icon-sm'} shrink-0`}
                    aria-hidden
                  />
                  <span
                    aria-hidden
                    className="dock-chip-label dock-chip-label-wide flex items-center"
                    data-folded={dockExpanded ? '' : undefined}
                  >
                    <span className="pr-lg">{m.dock_search()}</span>
                    <span className="flex items-center gap-3xs">
                      <Kbd>Ctrl</Kbd>
                      <Kbd>K</Kbd>
                    </span>
                  </span>
                </button>
              )}
              <DeskVoiceTrigger voice={voice} open={voiceOpen} triggerRef={voiceButton} />
              <AnimatePresence initial={false}>
                {mediaPage && !music && (
                  <DockChip
                    jump={jump}
                    key="media"
                    label={m.zone_media()}
                    selected={expanded && id === 'music'}
                    expanded={expanded && id === 'music'}
                    folded={titleFolded}
                    icon={<MusicNoteIcon className="size-icon" aria-hidden />}
                    text={m.zone_media()}
                    onClick={(button) => select('music', button)}
                  />
                )}
                {music && (
                  <DockChip
                    jump={jump}
                    key={music.id}
                    label={music.title}
                    selected={id === music.id}
                    expanded={expanded && id === music.id}
                    folded={titleFolded}
                    icon={<Cover className="size-touch rounded-full" />}
                    text={music.title}
                    onClick={(button) => select(music.id, button)}
                  />
                )}
                {items
                  .filter((item) => item.id === 'pomodoro')
                  .map((item) => (
                    <DockChip
                      jump={jump}
                      key={item.id}
                      label={item.title}
                      selected={id === item.id}
                      expanded={expanded && id === item.id}
                      folded={expanded}
                      icon={item.icon}
                      text={<span className="tabular-nums">{item.clock}</span>}
                      overlay={<PhasePing phase={item.phase} />}
                      onClick={(button) => select(item.id, button)}
                    />
                  ))}
                {pending.length > 0 && (
                  <DockChip
                    jump={jump}
                    key="proposals"
                    label={m.dock_proposals({ count: pending.length })}
                    selected={searchOpen}
                    expanded={searchOpen}
                    folded={expanded}
                    icon={<SparkleIcon className="size-icon" aria-hidden />}
                    onClick={(button) => {
                      if (searchOpen) fold();
                      else select('proposals', button);
                    }}
                  >
                    <span
                      aria-hidden
                      className={`ml-xs inline-flex h-md min-w-md items-center justify-center rounded-full px-2xs text-caption font-medium tabular-nums transition-colors ${
                        searchOpen ? 'bg-primary-foreground text-primary' : 'bg-primary text-primary-foreground'
                      }`}
                    >
                      {pending.length}
                    </span>
                  </DockChip>
                )}
                {others.map((item) => (
                  <DockChip
                    jump={jump}
                    key={item.id}
                    label={item.title}
                    selected={id === item.id}
                    expanded={expanded && id === item.id}
                    folded={titleFolded}
                    icon={
                      <Ring progress={item.progress} className="size-xl">
                        {item.icon}
                      </Ring>
                    }
                    text={item.title}
                    onClick={(button) => select(item.id, button)}
                  >
                    {item.count !== undefined && (
                      <span
                        aria-hidden
                        className={`ml-xs inline-flex h-md min-w-md items-center justify-center rounded-full px-2xs text-caption font-medium tabular-nums transition-colors ${
                          id === item.id ? 'bg-primary-foreground text-primary' : 'bg-primary text-primary-foreground'
                        }`}
                      >
                        {item.count}
                      </span>
                    )}
                  </DockChip>
                ))}
              </AnimatePresence>
            </div>
            {onToggleAssistant && (
              <AssistantDockChip
                assistantOpen={assistantOpen}
                assistantStatus={assistantStatus}
                assistantUnreadCount={assistantUnreadCount}
                assistantChipRef={assistantChipRef}
                expanded={dockExpanded}
                reduced={reduced}
                onToggle={onToggleAssistant}
              />
            )}
            {dockExpanded && <DockSeparator />}
            <div data-dock-palette className={searchOpen ? 'flex min-w-0 flex-1' : 'contents'}>
              <DeskCommandPalette
                open={searchOpen}
                onOpenChange={(next) => {
                  if (next) return;
                  // A question hands the focus to the chat composer, so the trigger does not take it back.
                  if (askedFromBar.current) setSelection({ pathname, id: '' });
                  else fold();
                  askedFromBar.current = false;
                }}
                onAsk={() => {
                  askedFromBar.current = true;
                }}
                belowField={<ProposalReviews compact />}
                onTriggerFocus={() => searchButton.current?.focus({ preventScroll: true })}
                onOpenAssistant={onOpenAssistant}
              />
            </div>
            {dockExpanded && !searchOpen && (
              <div data-dock-detail className="flex min-w-0 flex-1 items-center">
                {hasConfirmation ? (
                  <AgentConfirmationDockRow surface={confirmation} />
                ) : voiceOpen ? (
                  <DeskVoiceBar voice={voice} />
                ) : id === 'music' ? (
                  <div className="flex min-w-0 flex-1 items-center px-sm py-xs">
                    <div ref={onMediaSlot} className={filled ? 'flex min-w-0 flex-1' : 'hidden'} />
                    {!filled && <PlayerBar embedded actions={isOn('audio') ? <AudioButton /> : undefined} />}
                  </div>
                ) : (
                  selected && (
                    <div className="flex min-w-0 flex-1 items-center gap-md py-xs">
                      {selected.clock ? (
                        <div className="min-w-0 flex-1 pl-md">
                          <div className="flex items-baseline gap-md">
                            <span className="text-label text-muted-foreground">{selected.phase}</span>
                            <Readout>{selected.clock}</Readout>
                          </div>
                        </div>
                      ) : selected.progress !== undefined ? (
                        <div className="flex min-w-0 flex-1 flex-col gap-xs pl-md">
                          <div className="flex items-baseline gap-sm">
                            <span className="truncate text-label font-semibold">{selected.title}</span>
                            <span className="text-caption text-muted-foreground tabular-nums">
                              {`${Math.round(Math.min(selected.progress, 1) * 100)}%`}
                            </span>
                          </div>
                          <ProgressBar value={selected.progress} label={selected.title} />
                        </div>
                      ) : (
                        // With a list below (several jobs) the title stays short and the list takes the room.
                        <div className={`min-w-0 pl-md ${selected.count === undefined ? 'flex-1' : ''}`}>
                          <p className="truncate text-label font-semibold">{selected.title}</p>
                          <p className="text-caption text-muted-foreground">{selected.detail}</p>
                        </div>
                      )}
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
              </div>
            )}
            <DockSeparator spaced={!dockExpanded} />
            <button
              // raw-button: a folding dock chip with its own look
              ref={restore}
              type="button"
              className={`flex size-touch shrink-0 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-ring ${INTERACTION_PRESS}`}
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
        </motion.div>
        <AnimatePresence>
          {dockHidden && (
            <motion.button
              key="handle"
              ref={handleButton}
              initial={{ y: '100%' }}
              animate={{ y: 0 }}
              exit={{ y: '100%' }}
              transition={transition}
              type="button"
              aria-label={m.dock_restore({ items: summaries.join(', ') || m.dock_idle() })}
              className="desk-glass pointer-events-auto fixed bottom-0 flex h-md w-3xl items-center justify-center rounded-t-xl border border-b-0 focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => {
                setHandle(false);
                requestAnimationFrame(showAndFocus);
              }}
            >
              <DotsThreeIcon className="size-icon" aria-hidden />
            </motion.button>
          )}
        </AnimatePresence>
      </aside>
    </MotionConfig>
  );
}
