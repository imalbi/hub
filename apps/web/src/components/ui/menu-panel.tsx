// Hairline UI · split-button · MIT License
// Copyright (c) 2026 Hairline UI · https://hairlineui.com/license#components

'use client';

import * as React from 'react';
import { INTERACTION_FOCUS, useInteractionReducedMotion } from './ui-interaction-motion.ts';

export interface MenuPanelItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  onSelect: () => void;
  destructive?: boolean;
  disabled?: boolean;
}

export interface MenuPanelTriggerProps {
  ref: React.RefObject<HTMLButtonElement | null>;
  open: boolean;
  toggle: (e: React.MouseEvent<HTMLButtonElement>) => void;
  ariaProps: {
    'aria-haspopup': 'menu' | 'dialog';
    'aria-expanded': boolean;
    'aria-controls'?: string;
  };
}

export interface MenuPanelProps {
  /** Accessible name of the floating panel; the caller fills it in Italian. */
  label: string;
  items?: MenuPanelItem[];
  children?: React.ReactNode;
  align?: 'start' | 'end';
  minWidthRem?: number;
  disabled?: boolean;
  className?: string;
  trigger: (props: MenuPanelTriggerProps) => React.ReactNode;
}

// Exact physics & timing from Hairline FilterBar / SplitButton
const EASE = 'cubic-bezier(0.16,1,0.3,1)';
const UI = 'cubic-bezier(0.23,1,0.32,1)';
const OPEN = 280;
const CLOSE = 200;
// In rem: the desk root is 150%, so pixel geometry would come out too small there.
const PANEL_MIN_REM = 14;
const GAP_REM = 0.375;

type Phase = 'closed' | 'opening' | 'open' | 'closing';
type Box = { left: number; top: number; width: number; height: number };

function rootRem() {
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

export function MenuPanel({
  label,
  items,
  children,
  align = 'end',
  minWidthRem = PANEL_MIN_REM,
  disabled = false,
  className = '',
  trigger,
}: MenuPanelProps) {
  const reduced = useInteractionReducedMotion();
  const panelId = React.useId();
  const [phase, setPhase] = React.useState<Phase>('closed');
  const [box, setBox] = React.useState<Box>({ left: 0, top: 0, width: 0, height: 0 });
  const [geometry, setGeometry] = React.useState({ menuWidth: 0, gap: 0 });
  const [panelH, setPanelH] = React.useState(0);
  const [activeIndex, setActiveIndex] = React.useState(0);

  const wrapRef = React.useRef<HTMLDivElement | null>(null);
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const timer = React.useRef<number>(0);

  const itemList = items ?? [];
  const hasChildren = children !== undefined && children !== null && children !== false;
  // A panel carrying non-action content (e.g. a Switch) cannot use role="menu" without breaking menuitem semantics.
  const isActionMenu = !hasChildren && itemList.length > 0;
  const mounted = phase !== 'closed';
  const expanded = phase === 'open';
  const isOpen = mounted && phase !== 'closing';

  const openMenu = () => {
    if (disabled) return;
    const wrap = wrapRef.current;
    const triggerEl = triggerRef.current;
    if (!wrap || !triggerEl) return;
    window.clearTimeout(timer.current);
    const a = triggerEl.getBoundingClientRect();
    const w = wrap.getBoundingClientRect();
    const rem = rootRem();
    setBox({ left: a.left - w.left, top: a.top - w.top, width: a.width, height: a.height });
    setGeometry({ menuWidth: Math.max(minWidthRem * rem, w.width), gap: GAP_REM * rem });
    setActiveIndex(0);
    setPhase(reduced ? 'open' : 'opening');
  };

  const closeMenu = React.useCallback(
    (refocus = true) => {
      window.clearTimeout(timer.current);
      if (refocus) {
        triggerRef.current?.focus({ preventScroll: true });
      }
      if (reduced) {
        setPhase('closed');
        return;
      }
      setPhase('closing');
      timer.current = window.setTimeout(() => {
        setPhase('closed');
      }, CLOSE);
    },
    [reduced],
  );

  // FilterBar double-rAF expansion
  React.useEffect(() => {
    if (phase !== 'opening') return;
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setPhase('open'));
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [phase]);

  // Clean timer on unmount
  React.useEffect(() => () => window.clearTimeout(timer.current), []);

  // Measure content height dynamically
  React.useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const measure = () => setPanelH(panel.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [itemList.length, hasChildren, mounted]);

  // Close on outside pointer click
  React.useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || !wrapRef.current?.contains(e.target)) {
        closeMenu(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [isOpen, closeMenu]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!isOpen) {
      if (e.key === 'ArrowDown' && document.activeElement === triggerRef.current) {
        e.preventDefault();
        openMenu();
      }
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      return;
    }

    if (!isActionMenu) {
      if (e.key === 'ArrowDown' && document.activeElement === triggerRef.current) {
        e.preventDefault();
        const firstFocusable = panelRef.current?.querySelector<HTMLElement>(
          'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
        );
        firstFocusable?.focus();
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev < itemList.length - 1 ? prev + 1 : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev > 0 ? prev - 1 : itemList.length - 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIndex(itemList.length - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const current = itemList[activeIndex];
      if (current && !current.disabled) {
        closeMenu(true);
        current.onSelect();
      }
    }
  };

  const toggle = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (disabled) return;
    if (isOpen) {
      closeMenu();
    } else {
      openMenu();
    }
  };

  const { menuWidth, gap } = geometry;
  const targetLeft = align === 'end' ? box.left + box.width - menuWidth : box.left;
  const targetTop = box.top + box.height + gap;

  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- keys bubble up from the trigger and panel items inside; the wrapper itself is never focused // guard-private: allow lint rule name
    <div ref={wrapRef} onKeyDown={handleKeyDown} className={`relative isolate ${mounted ? 'z-50' : ''} ${className}`}>
      {trigger({
        ref: triggerRef,
        open: isOpen,
        toggle,
        ariaProps: {
          'aria-haspopup': isActionMenu ? 'menu' : 'dialog',
          'aria-expanded': isOpen,
          ...(mounted ? { 'aria-controls': panelId } : {}),
        },
      })}

      {/* Floating Panel: Morphs out from under the trigger with HairlineUI physics */}
      {mounted && (
        <div
          id={panelId}
          role={isActionMenu ? 'menu' : 'dialog'}
          aria-label={label}
          className="absolute z-50 overflow-hidden bg-surface text-foreground"
          style={{
            top: targetTop,
            left: expanded ? targetLeft : box.left,
            width: expanded ? menuWidth : box.width,
            height: expanded ? panelH : box.height,
            borderRadius: expanded ? 'var(--radius-md)' : box.height / 2,
            opacity: expanded ? 1 : 0,
            boxShadow: '0 0 0 1px var(--border)',
            transition: reduced
              ? 'none'
              : phase === 'closing'
                ? `width ${CLOSE}ms ${UI}, height ${CLOSE}ms ${UI}, left ${CLOSE}ms ${UI}, border-radius ${CLOSE}ms ${UI}, opacity ${CLOSE}ms ${UI}`
                : `width ${OPEN}ms ${UI}, height ${OPEN}ms ${UI}, left ${OPEN}ms ${UI}, border-radius ${OPEN}ms ${UI}, opacity 160ms ${UI}`,
          }}
        >
          <div
            ref={panelRef}
            inert={!expanded ? true : undefined}
            className="relative p-2xs"
            style={{
              width: menuWidth,
              opacity: expanded ? 1 : 0,
              transition: reduced ? 'none' : expanded ? `opacity 180ms ${EASE} 60ms` : 'opacity 90ms ease-out',
            }}
          >
            {isActionMenu && (
              /* The Internal Highlight Glides Between Menu Rows; rows and highlight share one height, so a step is 100%. */
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-2xs top-2xs h-touch rounded-sm bg-muted"
                style={{
                  transform: `translateY(${activeIndex * 100}%)`,
                  opacity: activeIndex >= 0 && itemList.length > 0 ? 1 : 0,
                  transition: reduced ? 'none' : `transform 160ms ${UI}`,
                }}
              />
            )}

            {children}

            {itemList.map((item, index) => {
              const isDestructive = item.destructive;
              const isSelected = isActionMenu && activeIndex === index;

              return (
                <button
                  key={item.id}
                  type="button"
                  role={isActionMenu ? 'menuitem' : undefined}
                  data-menu-item=""
                  disabled={item.disabled}
                  onPointerEnter={isActionMenu ? () => !item.disabled && setActiveIndex(index) : undefined}
                  onClick={() => {
                    closeMenu(false);
                    item.onSelect();
                  }}
                  className={`relative z-10 flex h-touch w-full cursor-pointer items-center gap-xs rounded-sm px-sm text-left text-label font-medium transition-colors select-none disabled:cursor-not-allowed disabled:opacity-40 ${
                    isDestructive
                      ? isSelected
                        ? 'font-semibold text-danger'
                        : 'text-danger/90'
                      : isSelected
                        ? 'font-semibold text-foreground'
                        : isActionMenu
                          ? 'text-muted-foreground'
                          : 'text-foreground hover:bg-muted'
                  } ${INTERACTION_FOCUS}`}
                >
                  {item.icon && (
                    <span
                      className={`inline-flex size-icon shrink-0 items-center justify-center ${
                        isDestructive ? 'text-danger' : 'text-muted-foreground'
                      }`}
                    >
                      {item.icon}
                    </span>
                  )}
                  <span className="flex-1 truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
