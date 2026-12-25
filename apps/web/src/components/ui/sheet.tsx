// Hairline UI · sheet · MIT License
// Copyright (c) 2026 Hairline UI · https://hairlineui.com/license#components

'use client';

import * as React from 'react';
import { XIcon } from '@phosphor-icons/react';
import { MODAL_ROOT, SCRIM, useModal } from './modal.ts';
import {
  EASE_OUT,
  INTERACTION_FOCUS,
  INTERACTION_PRESS,
  projectInertia,
  rubberBand,
  useInteractionReducedMotion,
} from './ui-interaction-motion.ts';

/* ─────────────────────────────────────────────────────────
 * SHEET: a panel that slides in from an edge
 *
 *   open     the page fades back; the panel slides in from its
 *            edge (right, left or bottom) and settles
 *   drag     grab the panel's header (or the bottom sheet's grip)
 *            and pull it toward its edge: it follows 1:1, resists
 *            the other way, and a throw (projected from release
 *            speed) or a pull past a third closes it; otherwise
 *            it springs back
 *   close    Escape, the close control, a drag or the veil;
 *            focus returns to what opened it
 * ───────────────────────────────────────────────────────── */

// The curve sheets slide on: a soft start and a long settle, like the system drawers on phones.
export const SHEET_DRAWER_EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
export const SHEET_BOTTOM_OUTER_CLASS = 'pointer-events-none absolute inset-x-0 bottom-0 flex justify-center';
export const SHEET_BOTTOM_SLIDE_WRAPPER_CLASS = 'pointer-events-auto flex w-full justify-center will-change-transform';
// The surface reaches the screen's edge behind the keyboard, which is translucent and has gaps around its bar on iOS;
// the padding keeps the content above it.
export const SHEET_BOTTOM_PANEL_CLASS =
  'flex max-h-[88dvh] w-full max-w-[40rem] flex-col rounded-t-[1.75rem] border-t border-border bg-surface pb-[calc(var(--keyboard-inset,0px)+max(var(--spacing-md),env(safe-area-inset-bottom)-var(--standalone-gap,0px)-var(--keyboard-inset,0px)))] shadow-[0_-20px_60px_rgb(0_0_0/0.45)] outline-none';

// The empty line before the content, taken back by the margin, is room for the focus ring of a first field, which a
// scroller clips.
export const SHEET_BODY_CLASS =
  "-mt-2xs min-h-0 flex-1 overflow-y-auto overscroll-contain px-lg pb-md text-label text-foreground before:block before:h-2xs before:content-['']";

export function useSheetDrag(side: 'right' | 'left' | 'bottom', close: () => void) {
  const panel = React.useRef<HTMLDivElement>(null);
  const drag = React.useRef<{
    start: number;
    last: number;
    t: number;
    v: number;
    d: number;
    size: number;
    moved: boolean;
  } | null>(null);
  const bottom = side === 'bottom';
  // +1 when moving toward the edge closes it.
  const sign = side === 'left' ? -1 : 1;

  const write = (d: number, animate: boolean) => {
    const el = panel.current;
    if (!el) return;
    el.style.transition = animate ? `transform 420ms ${SHEET_DRAWER_EASE}` : 'none';
    el.style.transform = d ? (bottom ? `translate3d(0,${d}px,0)` : `translate3d(${sign * d}px,0,0)`) : '';
  };

  const onPointerDown = (e: React.PointerEvent) => {
    // Match Element so clicking an SVG icon inside a header button skips drag capture.
    const target = e.target instanceof Element ? e.target : null;
    if (e.button !== 0 || target?.closest('button, a, input, textarea, select')) return;
    const el = panel.current;
    if (!el) return;
    const at = bottom ? e.clientY : e.clientX * sign;
    drag.current = {
      start: at,
      last: at,
      t: performance.now(),
      v: 0,
      d: 0,
      size: bottom ? el.offsetHeight : el.offsetWidth,
      moved: false,
    };
    if (e.currentTarget instanceof HTMLElement) {
      e.currentTarget.setPointerCapture(e.pointerId);
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const g = drag.current;
    if (!g) return;
    const at = bottom ? e.clientY : e.clientX * sign;
    if (!g.moved && Math.abs(at - g.start) < 6) return;
    if (!g.moved) {
      g.moved = true;
      g.start = at; // no jump when the drag takes over from the slop
    }
    const now = performance.now();
    g.v = (at - g.last) / Math.max(1, now - g.t);
    g.last = at;
    g.t = now;
    const raw = at - g.start;
    g.d = raw >= 0 ? raw : rubberBand(raw, g.size, 0.3);
    write(g.d, false);
  };

  const onPointerUp = () => {
    const g = drag.current;
    drag.current = null;
    if (!g || !g.moved) return;
    // Closing leaves the panel where the finger let go; the slide out carries on from there.
    if (projectInertia(g.d, g.v, 0.12) > g.size / 3) close();
    else write(0, true);
  };

  return {
    panel,
    grip: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
    },
  };
}

export type SheetGripProps = ReturnType<typeof useSheetDrag>['grip'];

export function SheetBottomGrip({
  grip,
  closeLabel,
  onClose,
}: {
  grip: SheetGripProps;
  closeLabel: string;
  onClose: () => void;
}) {
  return (
    <div
      {...grip}
      data-sheet-grip=""
      className="relative flex shrink-0 cursor-grab touch-none justify-center pt-xs pb-sm active:cursor-grabbing"
    >
      <span className="h-[0.3125rem] w-[2.25rem] rounded-full bg-border" aria-hidden="true" />
      <button
        type="button"
        onClick={onClose}
        aria-label={closeLabel}
        className="absolute top-1/2 left-1/2 h-[1px] w-[1px] -translate-x-1/2 -translate-y-1/2 overflow-hidden p-0 opacity-0"
      />
    </div>
  );
}

export interface SheetProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: React.ReactElement<React.HTMLAttributes<HTMLElement>>;
  side?: 'right' | 'left' | 'bottom';
  title?: React.ReactNode;
  /** Accessible name when no visible title is rendered. */
  ariaLabel?: string;
  description?: React.ReactNode;
  children?: React.ReactNode | ((api: { close: () => void }) => React.ReactNode);
  /** Controls that stay put above the scrolling content. Never a sticky bar inside it: iOS paints a line of the text over one. */
  bar?: React.ReactNode;
  footer?: React.ReactNode | ((api: { close: () => void }) => React.ReactNode);
  /** Accessible name of the close button (visually hidden on bottom sheets). */
  closeLabel?: string;
  /** Element or ref to focus immediately upon opening. */
  initialFocus?: React.RefObject<HTMLElement | null> | (() => HTMLElement | null) | null;
  /** Press on the veil closes it. Turn off for forms that would lose work. */
  dismissible?: boolean;
  /** Width of a side sheet in px at the 100% root; it grows with the root size like everything inside it. */
  width?: number;
  className?: string;
}

export function Sheet({
  open: controlled,
  defaultOpen = false,
  onOpenChange,
  trigger,
  side = 'right',
  title,
  ariaLabel,
  description,
  children,
  bar,
  footer,
  closeLabel = 'Chiudi',
  initialFocus,
  dismissible = true,
  width = 400,
  className = '',
}: SheetProps) {
  const reduced = useInteractionReducedMotion();
  const [own, setOwn] = React.useState(defaultOpen);
  const open = controlled ?? own;
  const setOpen = (next: boolean) => {
    if (controlled === undefined) setOwn(next);
    onOpenChange?.(next);
  };
  const close = () => setOpen(false);
  const { dialog, mounted, shown } = useModal(open, close, 320, initialFocus);
  const { panel, grip } = useSheetDrag(side, close);
  const titleId = React.useId();
  const descId = React.useId();
  const bottom = side === 'bottom';
  const sign = side === 'left' ? -1 : 1;
  const hidden = bottom ? 'translate3d(0,100%,0)' : `translate3d(${sign * 100}%,0,0)`;
  const hasHeader = title !== undefined || description !== undefined;
  const footerNode = typeof footer === 'function' ? footer({ close }) : footer;

  return (
    <>
      {trigger &&
        React.cloneElement(trigger, {
          'aria-haspopup': 'dialog',
          onClick: (e: React.MouseEvent<HTMLElement>) => {
            trigger.props.onClick?.(e);
            setOpen(true);
          },
        })}
      {mounted && (
        <dialog
          ref={dialog}
          aria-labelledby={title !== undefined ? titleId : undefined}
          aria-label={title === undefined ? (ariaLabel ?? closeLabel) : undefined}
          aria-describedby={description ? descId : undefined}
          className={MODAL_ROOT}
        >
          <div
            role="presentation"
            className={SCRIM}
            onClick={() => dismissible && close()}
            style={{ opacity: shown ? 1 : 0, transition: `opacity ${shown ? 300 : 240}ms ${EASE_OUT}` }}
          />
          <div
            className={
              bottom
                ? SHEET_BOTTOM_OUTER_CLASS
                : `pointer-events-none absolute inset-y-0 flex p-xs ${side === 'left' ? 'left-0' : 'right-0'}`
            }
            style={{ width: bottom ? undefined : `min(${width / 16}rem, 100vw)` }}
          >
            <div
              className={
                bottom ? SHEET_BOTTOM_SLIDE_WRAPPER_CLASS : 'pointer-events-auto flex size-full will-change-transform'
              }
              style={{
                transform: shown || reduced ? 'none' : hidden,
                opacity: reduced ? (shown ? 1 : 0) : 1,
                transition: reduced
                  ? 'opacity 160ms ease-out'
                  : `transform ${shown ? 500 : 320}ms ${SHEET_DRAWER_EASE}`,
              }}
            >
              <div
                ref={panel}
                data-modal-panel=""
                tabIndex={-1}
                className={`${
                  bottom
                    ? SHEET_BOTTOM_PANEL_CLASS
                    : 'flex h-full w-full flex-col rounded-[1.25rem] bg-background shadow-[0_0_0_1px_var(--border)] outline-none'
                } ${className}`}
              >
                {bottom && <SheetBottomGrip grip={grip} closeLabel={closeLabel} onClose={close} />}
                {(hasHeader || !bottom) && (
                  <div
                    {...grip}
                    className={`flex shrink-0 touch-none items-start gap-md px-lg ${
                      bottom ? 'pt-2xs pb-sm' : 'cursor-grab pt-lg pb-sm active:cursor-grabbing'
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-2xs">
                      {title !== undefined && (
                        <h2 id={titleId} className="text-title text-foreground">
                          {title}
                        </h2>
                      )}
                      {description && (
                        <p id={descId} className="text-label text-muted-foreground">
                          {description}
                        </p>
                      )}
                    </div>
                    {!bottom && (
                      <button
                        type="button"
                        aria-label={closeLabel}
                        onClick={close}
                        className={`-mr-xs flex size-xl shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground ${INTERACTION_PRESS} ${INTERACTION_FOCUS}`}
                      >
                        <XIcon className="size-icon-sm" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                )}
                {bar !== undefined && <div className="shrink-0 px-lg">{bar}</div>}
                {children !== undefined && (
                  <div className={SHEET_BODY_CLASS}>
                    {typeof children === 'function' ? children({ close }) : children}
                  </div>
                )}
                {footerNode !== undefined && (
                  <div className="flex shrink-0 flex-col-reverse gap-xs border-t border-border px-lg pt-md pb-xs sm:flex-row sm:justify-end">
                    {footerNode}
                  </div>
                )}
              </div>
            </div>
          </div>
        </dialog>
      )}
    </>
  );
}

export default Sheet;
