const tones = {
  accent: 'bg-accent',
  success: 'bg-success',
  danger: 'bg-danger',
  muted: 'bg-muted-foreground',
} as const;

const sizes = { sm: 'size-2xs', md: 'size-xs' } as const;

export type StatusTone = keyof typeof tones;

/** The small round state mark (running, done, failed, unread). Decorative: the row next to it says the state in words. */
export function StatusDot({
  tone,
  pulse = false,
  size = 'sm',
  className = '',
}: {
  tone: StatusTone;
  /** Something is under way; stops under reduced motion. */
  pulse?: boolean;
  size?: keyof typeof sizes;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      data-status-dot={tone}
      className={`shrink-0 rounded-full transition-colors ${sizes[size]} ${tones[tone]} ${pulse ? 'motion-safe:animate-pulse' : ''} ${className}`}
    />
  );
}
