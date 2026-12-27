// The one place for how a button looks: ActionButton, Button and IconButton all read it.
// Looks come from ActionButton (Hairline, MIT); `compact` is the small caption pill Hub used by hand.
export const BUTTON_BASE =
  'inline-flex cursor-pointer items-center justify-center rounded-full font-medium select-none disabled:cursor-default disabled:opacity-45 aria-disabled:cursor-default';

export const BUTTON_VARIANTS = {
  primary: 'bg-primary text-primary-foreground hover:bg-primary/90',
  secondary: 'bg-surface text-foreground shadow-[inset_0_0_0_1px_var(--border)] hover:bg-muted',
  // A veil, not bg-muted: on a muted card that hover would not show.
  outline: 'bg-transparent text-foreground shadow-[inset_0_0_0_1px_var(--border)] hover:bg-foreground/10',
  destructive:
    'bg-danger/10 text-danger dark:text-danger shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--danger)_30%,transparent)] hover:bg-danger/15',
  ghost: 'bg-transparent text-muted-foreground hover:bg-foreground/10 hover:text-foreground',
};

// Every size is at least 44 px on the phone; `compact` is smaller only from `md` up.
export const BUTTON_SIZES = {
  compact: 'px-sm py-2xs text-caption max-md:min-h-touch',
  sm: 'min-h-touch text-label px-sm',
  md: 'min-h-touch text-label px-md',
  lg: 'min-h-touch text-label px-lg',
};

export const ICON_BUTTON_SIZES = {
  compact: 'size-icon max-md:size-touch',
  md: 'size-touch',
};

export type ButtonVariant = keyof typeof BUTTON_VARIANTS;
