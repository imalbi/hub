// Hairline UI · dialog · MIT License
// Copyright (c) 2026 Hairline UI · https://hairlineui.com/license#components

'use client';

import * as React from 'react';
import { XIcon } from '@phosphor-icons/react';
import { useNarrow } from '../../lib/use-narrow.ts';
import { MODAL_ROOT, SCRIM, useModal } from './modal.ts';
import {
  SHEET_BOTTOM_OUTER_CLASS,
  SHEET_BOTTOM_PANEL_CLASS,
  SHEET_BOTTOM_SLIDE_WRAPPER_CLASS,
  SHEET_DRAWER_EASE,
  SheetBottomGrip,
  useSheetDrag,
} from './sheet.tsx';
import {
  EASE_OUT,
  INTERACTION_FOCUS,
  INTERACTION_PRESS,
  useInteractionReducedMotion,
} from './ui-interaction-motion.ts';

/* ─────────────────────────────────────────────────────────
 * DIALOG: a decision that needs the whole screen
 *
 *   open     the page fades back under a veil of its own
 *            background (no blur); the panel rises 8px, out of a
 *            4px blur, from 0.96
 *   close    Escape, the ✕ or a press on the veil; it sinks back
 *            the way it came and focus returns to what opened it
 *   long     the body scrolls inside the panel; the page behind
 *            never moves
 *   narrow   below 48rem it renders as a bottom Sheet while keeping
 *            open and inner form state across width changes
 *
 * The native <dialog>: focus stays inside, the page is inert,
 * and it sits above everything without z-index games.
 * ───────────────────────────────────────────────────────── */

export interface DialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** A button that opens it. */
  trigger?: React.ReactElement<React.HTMLAttributes<HTMLElement>>;
  title?: React.ReactNode;
  /** Accessible name when no visible title is rendered. */
  ariaLabel?: string;
  description?: React.ReactNode;
  /** The body, or a function that gets `close`. */
  children?: React.ReactNode | ((api: { close: () => void }) => React.ReactNode);
  /** Buttons along the bottom, or a function that gets `close`. */
  footer?: React.ReactNode | ((api: { close: () => void }) => React.ReactNode);
  /** A named width (`--spacing-dialog-*`): 25, 32.5, 48 or 56rem. */
  size?: 'sm' | 'md' | 'lg' | 'xl' | '2xl';
  /** Accessible name of the close button. */
  closeLabel?: string;
  /** Element or ref to focus immediately upon opening. */
  initialFocus?: React.RefObject<HTMLElement | null> | (() => HTMLElement | null) | null;
  /** Press on the veil closes it. Turn off for forms that would lose work. */
  dismissible?: boolean;
  /** Show the background veil on wide desktop (always on for narrow bottom sheets). */
  scrim?: boolean;
  /** Render children without default body padding or header chrome on wide desktop. */
  flush?: boolean;
  /** Optional class override for the outer positioning wrapper on wide desktop. */
  wrapperClassName?: string;
  className?: string;
}

const WIDTH = {
  sm: 'max-w-dialog-sm',
  md: 'max-w-dialog-md',
  lg: 'max-w-dialog-lg',
  xl: 'max-w-dialog-xl',
  '2xl': 'max-w-dialog-2xl',
};

export function Dialog({
  open: controlled,
  defaultOpen = false,
  onOpenChange,
  trigger,
  title,
  ariaLabel,
  description,
  children,
  footer,
  size = 'md',
  dismissible = true,
  scrim = true,
  flush = false,
  wrapperClassName,
  closeLabel = 'Chiudi',
  initialFocus,
  className = '',
}: DialogProps) {
  const narrow = useNarrow();
  const reduced = useInteractionReducedMotion();
  const [own, setOwn] = React.useState(defaultOpen);
  const open = controlled ?? own;
  const setOpen = (next: boolean) => {
    if (controlled === undefined) setOwn(next);
    onOpenChange?.(next);
  };
  const close = () => setOpen(false);
  const { dialog, mounted, shown } = useModal(open, close, narrow ? 320 : 220, initialFocus);
  const { panel, grip } = useSheetDrag('bottom', close);
  const titleId = React.useId();
  const descId = React.useId();
  const ease = EASE_OUT;
  const hasHeader = title !== undefined || description !== undefined;
  const showDesktopHeader = hasHeader || !flush;
  const desktopWrapper =
    wrapperClassName ??
    'pointer-events-none absolute inset-0 flex items-end justify-center p-sm sm:items-center sm:p-lg';
  const showScrim = narrow || scrim;
  const bodyClass = narrow
    ? flush
      ? 'min-h-0 flex-1 overflow-y-auto overscroll-contain text-foreground'
      : 'min-h-0 flex-1 overflow-y-auto overscroll-contain px-lg pb-md text-label text-foreground'
    : flush
      ? 'min-h-0 flex-1 overflow-y-auto overscroll-contain text-foreground'
      : 'min-h-0 flex-1 overflow-y-auto overscroll-contain px-lg py-xs text-label text-foreground';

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
          {showScrim ? (
            <div
              role="presentation"
              className={SCRIM}
              onClick={() => dismissible && close()}
              style={{
                opacity: shown ? 1 : 0,
                transition: `opacity ${shown ? (narrow ? 300 : 260) : narrow ? 240 : 200}ms ${ease}`,
              }}
            />
          ) : null}
          <div className={narrow ? SHEET_BOTTOM_OUTER_CLASS : desktopWrapper}>
            <div
              className={narrow ? SHEET_BOTTOM_SLIDE_WRAPPER_CLASS : 'contents'}
              style={
                narrow
                  ? {
                      transform: shown || reduced ? 'none' : 'translate3d(0,100%,0)',
                      opacity: reduced ? (shown ? 1 : 0) : 1,
                      transition: reduced
                        ? 'opacity 160ms ease-out'
                        : `transform ${shown ? 500 : 320}ms ${SHEET_DRAWER_EASE}`,
                    }
                  : undefined
              }
            >
              <div
                ref={panel}
                data-modal-panel=""
                tabIndex={-1}
                className={
                  narrow
                    ? `${SHEET_BOTTOM_PANEL_CLASS} ${flush ? '' : className}`
                    : `${WIDTH[size]} pointer-events-auto relative flex max-h-[85dvh] w-full flex-col rounded-lg bg-background shadow-[0_0_0_1px_var(--border)] outline-none ${className}`
                }
                style={
                  narrow
                    ? undefined
                    : {
                        opacity: shown ? 1 : 0,
                        translate: shown || reduced ? '0 0' : '0 8px',
                        scale: shown || reduced ? '1' : '0.96',
                        filter: shown || reduced ? 'blur(0px)' : 'blur(4px)',
                        transition: reduced
                          ? 'opacity 160ms ease-out'
                          : shown
                            ? `opacity 240ms ${ease}, translate 420ms ${ease}, scale 420ms ${ease}, filter 240ms ${ease}`
                            : `opacity 180ms ${ease}, translate 220ms ${ease}, scale 220ms ${ease}, filter 180ms ${ease}`,
                      }
                }
              >
                {narrow ? <SheetBottomGrip grip={grip} closeLabel={closeLabel} onClose={close} /> : null}
                {(narrow ? hasHeader : showDesktopHeader) ? (
                  <div
                    {...(narrow ? grip : {})}
                    className={
                      narrow
                        ? 'flex shrink-0 touch-none items-start gap-md px-lg pt-2xs pb-sm'
                        : 'flex items-start gap-md px-lg pt-md pb-xs'
                    }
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
                    {!narrow && (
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
                ) : null}
                {children !== undefined && (
                  <div className={bodyClass}>{typeof children === 'function' ? children({ close }) : children}</div>
                )}
                {footer !== undefined && (
                  <div
                    className={
                      narrow
                        ? 'flex shrink-0 flex-col-reverse gap-xs border-t border-border px-lg pt-md pb-xs sm:flex-row sm:justify-end'
                        : 'flex flex-col-reverse gap-xs px-lg pt-md pb-md sm:flex-row sm:justify-end'
                    }
                  >
                    {typeof footer === 'function' ? footer({ close }) : footer}
                  </div>
                )}
                {!narrow && !flush && footer === undefined && <div className="h-md" />}
              </div>
            </div>
          </div>
        </dialog>
      )}
    </>
  );
}

export default Dialog;
