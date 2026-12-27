// Hairline UI · popover · MIT License
// Copyright (c) 2026 Hairline UI · https://hairlineui.com/license#components

'use client';

import * as React from 'react';
import { createPortal } from 'react-dom';
import { enterStyle, themeVars, useDismiss, useFloating, usePresence, type Align, type Side } from './floating.ts';
import { Sheet } from './sheet.tsx';
import { useInteractionReducedMotion } from './ui-interaction-motion.ts';
import { useNarrow } from '../../lib/use-narrow.ts';

/* ─────────────────────────────────────────────────────────
 * POPOVER: a small panel that belongs to a button
 *
 *   open     the panel rises off its trigger out of a blur, from
 *            the point on the trigger nearest to it, and flips
 *            or shifts to stay in the window
 *   inside   focus moves to the first field in it (or the panel)
 *   phone    a bottom sheet instead (Hub): beside its trigger the panel was cut and covered the page
 *   close    Escape returns focus to the trigger; a press
 *            outside just closes; `close()` from inside too
 *
 * For a list of actions use DropdownMenu; this is for content
 * (a short form, a colour picker, details).
 * ───────────────────────────────────────────────────────── */

export interface PopoverProps {
  trigger: React.ReactElement<React.HTMLAttributes<HTMLElement>>;
  /** The content, or a function that gets `close`. */
  children: React.ReactNode | ((api: { close: () => void }) => React.ReactNode);
  side?: Side;
  align?: Align;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Width of the panel: a named step (`--spacing-popover-*`), 17.5, 24 or 32rem. */
  size?: 'sm' | 'md' | 'lg' | 'xl';
  /** Accessible name of the panel. */
  label?: string;
  className?: string;
}

const WIDTH = { sm: 'w-popover-sm', md: 'w-popover-md', lg: 'w-popover-lg', xl: 'w-popover-xl' };

const FOCUSABLE = 'input, textarea, select, button, [href], [tabindex]:not([tabindex="-1"])';

export function Popover({
  trigger,
  children,
  side = 'bottom',
  align = 'center',
  open: controlled,
  onOpenChange,
  size = 'md',
  label,
  className = '',
}: PopoverProps) {
  const narrow = useNarrow();
  const reduced = useInteractionReducedMotion();
  const anchor = React.useRef<HTMLSpanElement>(null);
  const surface = React.useRef<HTMLDivElement>(null);
  const [own, setOwn] = React.useState(false);
  const open = controlled ?? own;
  const { mounted, shown } = usePresence(open && !narrow, 180);
  const place = useFloating({ open: mounted, anchor, floating: surface, side, align, offset: 8 });
  const [vars, setVars] = React.useState<React.CSSProperties>({});
  const id = React.useId();
  const triggerId = React.useId();

  const setOpen = (next: boolean, refocus = false) => {
    if (controlled === undefined) setOwn(next);
    onOpenChange?.(next);
    // By id rather than a ref: this runs from handlers that are created while rendering.
    if (!next && refocus) document.getElementById(trigger.props.id ?? triggerId)?.focus();
  };

  useDismiss(open && !narrow, (reason) => setOpen(false, reason === 'escape'), [anchor, surface]);

  React.useLayoutEffect(() => {
    if (mounted) setVars(themeVars(anchor.current));
  }, [mounted]);

  React.useEffect(() => {
    if (!open || narrow || !place.ready) return;
    const el = surface.current;
    (el?.querySelector<HTMLElement>(FOCUSABLE) ?? el)?.focus({ preventScroll: true });
  }, [open, narrow, place.ready]);

  const close = () => setOpen(false, true);
  const content = typeof children === 'function' ? children({ close }) : children;

  return (
    <>
      <span ref={anchor} className="inline-flex">
        {React.cloneElement(trigger, {
          id: trigger.props.id ?? triggerId,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-controls': open ? id : undefined,
          onClick: (e: React.MouseEvent<HTMLElement>) => {
            trigger.props.onClick?.(e);
            setOpen(!open);
          },
        })}
      </span>
      {narrow && (
        <Sheet side="bottom" ariaLabel={label} open={open} onOpenChange={setOpen}>
          {content}
        </Sheet>
      )}
      {mounted &&
        createPortal(
          <div
            ref={surface}
            id={id}
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a non-modal panel placed by hand; a native <dialog> brings its own top layer and focus rules
            role="dialog"
            aria-label={label}
            tabIndex={-1}
            className={`${WIDTH[size]} fixed top-0 left-0 z-[55] max-w-[calc(100vw-1rem)] rounded-lg bg-background p-md text-label text-foreground shadow-[0_0_0_1px_var(--border)] outline-none ${className}`}
            style={{
              ...vars,
              left: place.x,
              top: place.y,
              transformOrigin: place.origin,
              ...enterStyle(shown, place.side, reduced),
            }}
          >
            {content}
          </div>,
          document.body,
        )}
    </>
  );
}

export default Popover;
