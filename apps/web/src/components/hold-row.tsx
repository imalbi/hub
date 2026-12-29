import * as React from 'react';
import { m } from '../paraglide/messages.js';
import { Sheet } from './ui/sheet.tsx';
import { toast } from './ui/toast-stack.tsx';
import { INTERACTION_FOCUS } from './ui/ui-interaction-motion.ts';
import { useHoldRow } from './use-hold-row.ts';

export interface HoldRowAction {
  id: string;
  label: string;
  icon: React.ReactNode;
  onAction: () => void | Promise<void>;
}

export interface HoldRowProps {
  /** Names the row for the keyboard-only trigger button. */
  label: string;
  /** Heading shown inside the sheet. */
  title: React.ReactNode;
  /** Typography/clamp classes for the sheet heading. */
  titleClassName?: string;
  subtitle?: React.ReactNode;
  /** Accessible name of the sheet dialog. Defaults to "Azioni". */
  sheetLabel?: string;
  /** Accessible name of the keyboard-only trigger button. */
  actionsLabel?: string;
  actions?: HoldRowAction[];
  /** Custom sheet body (e.g. music's shared AddToPlaylistContent). */
  renderSheet?: (api: { close: () => void }) => React.ReactNode;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
}

/** Shared long-press gesture and bottom sheet for phone list rows. Lives outside SwipeActions. */
export function HoldRow({
  label,
  title,
  titleClassName = 'text-body font-medium text-foreground',
  subtitle,
  sheetLabel,
  actionsLabel,
  actions,
  renderSheet,
  disabled = false,
  className = '',
  children,
}: HoldRowProps) {
  const [open, setOpen] = React.useState(false);
  const { rootRef, down } = useHoldRow({
    disabled,
    onOpen: () => setOpen(true),
  });

  const close = () => setOpen(false);
  const dialogLabel = sheetLabel ?? m.hold_actions();
  const triggerLabel = actionsLabel ?? m.hold_actions_named({ label });

  const runAction = (action: HoldRowAction) => {
    close();
    void Promise.resolve()
      .then(() => action.onAction())
      .catch(() => {
        toast.error(m.palette_error());
      });
  };

  return (
    <>
      <div
        ref={rootRef}
        data-hold-row=""
        data-down={down ? 'true' : undefined}
        className={`hold-row relative ${className}`}
      >
        {children}
        {!disabled && (
          <button
            // raw-button: focus-only row action pill matching swipe-actions.tsx
            type="button"
            data-hold-trigger=""
            aria-label={triggerLabel}
            onClick={() => setOpen(true)}
            className={`sr-only whitespace-nowrap focus-visible:not-sr-only focus-visible:absolute focus-visible:top-1/2 focus-visible:right-xs focus-visible:z-50 focus-visible:inline-flex focus-visible:min-h-touch focus-visible:-translate-y-1/2 focus-visible:cursor-pointer focus-visible:items-center focus-visible:rounded-full focus-visible:border focus-visible:border-border focus-visible:bg-background focus-visible:px-sm focus-visible:text-caption focus-visible:font-medium focus-visible:text-foreground ${INTERACTION_FOCUS}`}
          >
            {m.hold_actions()}
          </button>
        )}
      </div>
      <Sheet open={open} onOpenChange={setOpen} side="bottom" ariaLabel={dialogLabel}>
        <div className="flex flex-col">
          <div className="pb-sm">
            <p className={titleClassName}>{title}</p>
            {subtitle && <p className="mt-2xs text-caption text-muted-foreground">{subtitle}</p>}
          </div>
          {renderSheet
            ? renderSheet({ close })
            : actions?.map((action) => (
                <button
                  key={action.id}
                  type="button"
                  onClick={() => runAction(action)}
                  className="-mx-lg flex min-h-touch cursor-pointer items-center gap-sm border-t border-dashed border-border px-lg py-sm text-left text-body font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-accent"
                >
                  <span className="shrink-0 [&_svg]:size-icon" aria-hidden="true">
                    {action.icon}
                  </span>
                  <span className="min-w-0 flex-1">{action.label}</span>
                </button>
              ))}
        </div>
      </Sheet>
    </>
  );
}
