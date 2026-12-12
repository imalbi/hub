// Hairline UI · split-button · MIT License
// Copyright (c) 2026 Hairline UI · https://hairlineui.com/license#components

'use client';

import * as React from 'react';
import { CaretDownIcon } from '@phosphor-icons/react';
import { MenuPanel, type MenuPanelItem } from './menu-panel.tsx';
import { TextMorph } from './text-morph.tsx';
import { INTERACTION_FOCUS, interactionIcon, useInteractionReducedMotion } from './ui-interaction-motion.ts';

export type SplitMenuItem = MenuPanelItem;

export interface SplitButtonProps {
  label: string;
  icon?: React.ReactNode;
  onClick?: () => void;
  menuItems: SplitMenuItem[];
  variant?: 'primary' | 'secondary' | 'destructive';
  disabled?: boolean;
  loading?: boolean;
  /** Accessible name of the chevron and the menu; the caller fills it in Italian. */
  menuLabel: string;
  className?: string;
}

const EASE = 'cubic-bezier(0.16,1,0.3,1)';

const variantStyles = {
  primary: {
    container: 'bg-primary text-primary-foreground',
    action: 'hover:bg-primary-foreground/10 active:bg-primary-foreground/15 text-primary-foreground',
    trigger: 'hover:bg-primary-foreground/10 active:bg-primary-foreground/15 text-primary-foreground',
    divider: 'bg-primary-foreground/25',
  },
  secondary: {
    container: 'bg-surface text-foreground shadow-[inset_0_0_0_1px_var(--border)]',
    action: 'hover:bg-muted active:bg-muted/80 text-foreground',
    trigger: 'hover:bg-muted active:bg-muted/80 text-foreground',
    divider: 'bg-border',
  },
  destructive: {
    container: 'bg-danger/10 text-danger shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--danger)_30%,transparent)]',
    action: 'hover:bg-danger/15 active:bg-danger/20 text-danger',
    trigger: 'hover:bg-danger/15 active:bg-danger/20 text-danger',
    divider: 'bg-danger/25',
  },
};

export function SplitButton({
  label,
  icon,
  onClick,
  menuItems,
  variant = 'primary',
  disabled = false,
  loading = false,
  menuLabel,
  className = '',
}: SplitButtonProps) {
  const reduced = useInteractionReducedMotion();
  const v = variantStyles[variant];
  const inert = disabled || loading;

  const handleActionClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (inert) {
      e.preventDefault();
      return;
    }
    onClick?.();
  };

  return (
    <MenuPanel
      label={menuLabel}
      items={menuItems}
      align="end"
      disabled={inert}
      className={`inline-flex h-touch items-stretch rounded-full text-label transition-[scale] duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] select-none has-[button:active:not(:disabled)]:scale-[0.98] motion-reduce:transition-none motion-reduce:has-[button:active]:scale-100 ${v.container} ${
        disabled ? 'opacity-45' : ''
      } ${className}`}
      trigger={({ ref, open, toggle, ariaProps }) => (
        <>
          {/* Primary Action Button */}
          <button
            type="button"
            disabled={inert}
            onClick={handleActionClick}
            aria-busy={loading || undefined}
            className={`relative inline-flex cursor-pointer items-center justify-center gap-xs rounded-l-full pr-sm pl-md font-medium whitespace-nowrap transition-colors duration-200 disabled:cursor-default ${v.action} ${INTERACTION_FOCUS}`}
          >
            {/* The slot opens for an icon or the spinner; they trade places through a blur. */}
            <span
              aria-hidden="true"
              className="relative flex size-icon shrink-0 items-center justify-center"
              style={{
                width: icon || loading ? undefined : 0,
                marginRight: icon || loading ? undefined : 'calc(-1 * var(--spacing-xs))',
                transition: reduced ? 'none' : `width 380ms ${EASE}, margin-right 380ms ${EASE}`,
              }}
            >
              <span
                className="absolute inset-0 flex items-center justify-center"
                style={interactionIcon(!loading, reduced)}
              >
                {icon}
              </span>
              <span
                className="absolute inset-0 flex items-center justify-center"
                style={interactionIcon(loading, reduced)}
              >
                <span
                  className={`size-sm shrink-0 rounded-full border-[1.5px] border-current border-t-transparent ${loading ? 'animate-spin' : ''}`}
                />
              </span>
            </span>
            <TextMorph>{label}</TextMorph>
          </button>

          {/* Quiet Hairline Divider */}
          <span aria-hidden="true" className={`my-xs w-px self-stretch ${v.divider}`} />

          {/* Dropdown Chevron Trigger Button */}
          <button
            ref={ref}
            type="button"
            disabled={inert}
            onClick={toggle}
            aria-label={menuLabel}
            {...ariaProps}
            className={`relative inline-flex cursor-pointer items-center justify-center rounded-r-full px-sm transition-colors duration-200 disabled:cursor-default ${v.trigger} ${INTERACTION_FOCUS}`}
          >
            <CaretDownIcon
              className="size-icon"
              style={{
                transform: open ? 'rotate(180deg)' : 'none',
                transition: reduced ? 'none' : `transform 300ms ${EASE}`,
              }}
            />
          </button>
        </>
      )}
    />
  );
}
