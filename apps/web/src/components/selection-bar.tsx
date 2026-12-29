import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { NoteIcon, SparkleIcon } from '@phosphor-icons/react';
import { useHotkeys, type LetterKey } from '@tanstack/react-hotkeys';
import type { CurrentRecord } from '../lib/current-record.ts';
import { useIsOn } from '../lib/enabled-modules.ts';
import { shortcutGroups } from '../lib/shortcut-groups.ts';
import { useNarrow } from '../lib/use-narrow.ts';
import { openCapture } from '../modules/notes/store.ts';
import { m } from '../paraglide/messages.js';
import { useOptionalAssistantState } from '../shell/assistant-state.tsx';
import {
  placeSelectionBar,
  selectionLines,
  truncateNoteText,
  type SelectionBarPlacement,
  type SelectionRect,
} from './selection-bar-layout.ts';
import { Button } from './ui/button.tsx';
import { Kbd } from './ui/kbd.tsx';
import { useInteractionReducedMotion } from './ui/ui-interaction-motion.ts';

export type SelectionAction = {
  id: string;
  label: string;
  icon?: ReactNode;
  kbd?: LetterKey;
  onSelect: (text: string) => void;
  /** Return false to hide this action for the current selected text. */
  when?: (text: string) => boolean;
};

type SelectionSnapshot = {
  text: string;
  rects: SelectionRect[];
};

const GAP_PX = 8;
const VIEWPORT_PADDING_PX = 8;
const ENTER_MS = 160;
const ENTER_EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';

function readSnapshot(container: Element): SelectionSnapshot | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return null;
  const text = sel.toString();
  if (!text.trim()) return null;
  const rects = Array.from(range.getClientRects(), (rect) => ({
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
  }));
  if (!selectionLines(rects)) return null;
  return { text, rects };
}

function measureBounds(container: Element, ownerDialog: HTMLDialogElement | null): SelectionRect {
  const box = container.getBoundingClientRect();
  let top = VIEWPORT_PADDING_PX;
  let bottom = window.innerHeight - VIEWPORT_PADDING_PX;
  let node: HTMLElement | null = container.parentElement;
  while (node && node !== ownerDialog && node !== document.documentElement) {
    const style = getComputedStyle(node);
    if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
      const rect = node.getBoundingClientRect();
      top = Math.max(top, rect.top + VIEWPORT_PADDING_PX);
      bottom = Math.min(bottom, rect.bottom - VIEWPORT_PADDING_PX);
    }
    node = node.parentElement;
  }
  return {
    left: Math.max(box.left, VIEWPORT_PADDING_PX),
    right: Math.min(box.right, window.innerWidth - VIEWPORT_PADDING_PX),
    top,
    bottom,
  };
}

function isBehindAnotherDialog(ownerDialog: HTMLDialogElement | null): boolean {
  const dialogs = document.querySelectorAll<HTMLDialogElement>('dialog[open]');
  const topmost = dialogs[dialogs.length - 1] ?? null;
  return topmost !== null && topmost !== ownerDialog;
}

/** Shared "Chiedi a Hub" (H) and "Salva nota" (N) actions for SelectionBar. */
export function useSelectionActions({
  about = null,
  onAsk,
}: {
  about?: CurrentRecord | null;
  /** Runs right before opening the assistant composer (e.g. closing a modal). */
  onAsk?: () => void;
} = {}): SelectionAction[] {
  const assistant = useOptionalAssistantState();
  const notesOn = useIsOn()('notes');
  return [
    ...(assistant
      ? [
          {
            id: 'ask',
            label: m.selection_ask_hub(),
            icon: <SparkleIcon className="size-icon-sm" aria-hidden="true" />,
            kbd: 'H' as const,
            onSelect: (text: string) => {
              onAsk?.();
              assistant.openWithQuote(text);
            },
          },
        ]
      : []),
    ...(notesOn
      ? [
          {
            id: 'note',
            label: m.selection_save_note(),
            icon: <NoteIcon className="size-icon-sm" aria-hidden="true" />,
            kbd: 'N' as const,
            onSelect: (text: string) => {
              openCapture(undefined, about, undefined, truncateNoteText(text));
            },
          },
        ]
      : []),
  ];
}

/** Floating action bar above text selected inside its wrapped area. Desk only. */
export function SelectionBar({
  actions,
  label,
  disabled = false,
  className = '',
  children,
}: {
  actions: readonly SelectionAction[];
  label?: string;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const narrow = useNarrow();
  const reduced = useInteractionReducedMotion();
  const containerRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [snapshot, setSnapshot] = useState<SelectionSnapshot | null>(null);
  const [portalDialog, setPortalDialog] = useState<HTMLDialogElement | null>(null);
  const [placement, setPlacement] = useState<SelectionBarPlacement | null>(null);
  const [shown, setShown] = useState(false);

  const visibleActions = snapshot ? actions.filter((action) => (action.when ? action.when(snapshot.text) : true)) : [];
  const active = Boolean(!narrow && !disabled && snapshot && visibleActions.length > 0);
  const barVisible = active && placement !== null;

  function dismiss() {
    window.getSelection()?.removeAllRanges();
    setSnapshot(null);
    setPlacement(null);
    setShown(false);
  }

  function runAction(action: SelectionAction) {
    if (!snapshot) return;
    const text = snapshot.text;
    // Restore focus inside the dialog before unmounting so a stacked dialog returns focus there.
    if (barRef.current?.contains(document.activeElement)) {
      const target =
        portalDialog?.querySelector<HTMLElement>('[data-modal-panel]') ?? portalDialog ?? containerRef.current;
      target?.focus({ preventScroll: true });
    }
    dismiss();
    action.onSelect(text);
  }

  useEffect(() => {
    if (narrow || disabled) return undefined;
    const container = containerRef.current;
    if (!container) return undefined;

    let dragging = false;

    const update = () => {
      const next = readSnapshot(container);
      if (!next) {
        setSnapshot(null);
        setPlacement(null);
        setShown(false);
        return;
      }
      setPortalDialog(container.closest('dialog'));
      setSnapshot(next);
    };

    const onSelectionChange = () => {
      if (dragging) return;
      update();
    };

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && barRef.current?.contains(target)) return;
      if (target instanceof Node && container.contains(target)) {
        dragging = true;
        setSnapshot(null);
        setPlacement(null);
        setShown(false);
        return;
      }
      setSnapshot(null);
      setPlacement(null);
      setShown(false);
    };

    const onPointerUp = () => {
      if (!dragging) return;
      dragging = false;
      update();
    };

    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, [narrow, disabled, containerRef, barRef]);

  useLayoutEffect(() => {
    if (!active || !snapshot) return undefined;
    const container = containerRef.current;
    const bar = barRef.current;
    if (!container || !bar) return undefined;

    let frame = 0;
    const measure = () => {
      const current = readSnapshot(container);
      if (!current) {
        setSnapshot(null);
        setPlacement(null);
        setShown(false);
        return;
      }
      const lines = selectionLines(current.rects) ?? selectionLines(snapshot.rects);
      if (!lines) {
        setPlacement(null);
        return;
      }
      const bounds = measureBounds(container, portalDialog);
      const next = placeSelectionBar(lines, { width: bar.offsetWidth, height: bar.offsetHeight }, bounds, GAP_PX);
      setPlacement((prev) =>
        prev && next && prev.left === next.left && prev.top === next.top && prev.side === next.side ? prev : next,
      );
    };

    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };

    measure();
    const ro = new ResizeObserver(schedule);
    ro.observe(bar);
    ro.observe(container);
    window.addEventListener('scroll', schedule, { capture: true, passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
      window.removeEventListener('scroll', schedule, { capture: true });
      window.removeEventListener('resize', schedule);
    };
  }, [active, snapshot, portalDialog, containerRef, barRef]);

  useEffect(() => {
    if (!barVisible) {
      return undefined;
    }
    if (reduced) {
      const frame = requestAnimationFrame(() => setShown(true));
      return () => cancelAnimationFrame(frame);
    }
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setShown(true));
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [barVisible, reduced]);

  const cardGroup = shortcutGroups.card();
  useHotkeys(
    [
      {
        hotkey: 'Escape',
        callback: (event) => {
          if (isBehindAnotherDialog(portalDialog)) return;
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        },
        // Scope to the owning <dialog> so @tanstack/hotkeys does not yield Escape to the dialog itself.
        // Omit `target` when outside a dialog: passing `target: undefined` resolves to `null` and skips registration.
        options: {
          enabled: barVisible,
          ...(portalDialog ? { target: portalDialog } : {}),
          ignoreInputs: false,
          preventDefault: true,
          stopPropagation: true,
        },
      },
      ...visibleActions.flatMap((action) =>
        action.kbd
          ? [
              {
                hotkey: action.kbd,
                callback: (event: KeyboardEvent) => {
                  if (event.repeat || isBehindAnotherDialog(portalDialog)) return;
                  event.preventDefault();
                  event.stopPropagation();
                  runAction(action);
                },
                options: {
                  enabled: barVisible,
                  ...(portalDialog ? { target: portalDialog } : {}),
                  preventDefault: true,
                  stopPropagation: true,
                  meta: { name: action.label, group: cardGroup },
                },
              },
            ]
          : [],
      ),
    ],
    { capture: true, ignoreDefaultPrevented: false, conflictBehavior: 'allow' },
  );

  const portalTarget = portalDialog ?? (typeof document !== 'undefined' ? document.body : null);

  return (
    <div ref={containerRef} className={className}>
      {children}
      {active &&
        portalTarget &&
        createPortal(
          <div
            ref={barRef}
            role="toolbar"
            aria-label={label ?? m.selection_bar_label()}
            data-selection-bar=""
            data-side={placement?.side ?? 'top'}
            className="desk-glass fixed z-50 flex items-center gap-3xs rounded-full border border-glass-border p-3xs text-foreground"
            style={{
              left: placement ? `${placement.left}px` : '-9999px',
              top: placement ? `${placement.top}px` : '-9999px',
              transform: placement?.side === 'bottom' ? 'translate(-50%, 0)' : 'translate(-50%, -100%)',
              visibility: placement ? 'visible' : 'hidden',
              opacity: shown && placement ? 1 : 0,
              translate: shown || reduced ? '0 0' : '0 4px',
              transition: reduced
                ? 'opacity 120ms ease-out'
                : `opacity ${ENTER_MS}ms ${ENTER_EASE}, translate ${ENTER_MS}ms ${ENTER_EASE}`,
            }}
          >
            {visibleActions.map((action) => (
              <Button
                key={action.id}
                variant="ghost"
                aria-keyshortcuts={action.kbd?.toLowerCase()}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runAction(action)}
              >
                {action.icon}
                {action.label}
                {action.kbd && (
                  <span aria-hidden="true">
                    <Kbd>{action.kbd}</Kbd>
                  </span>
                )}
              </Button>
            ))}
          </div>,
          portalTarget,
        )}
    </div>
  );
}
