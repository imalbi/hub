const fills = {
  foreground: 'bg-foreground',
  accent: 'bg-accent',
  danger: 'bg-danger',
  muted: 'bg-muted-foreground',
} as const;

const heights = { hairline: 'h-3xs', thin: 'h-2xs' } as const;

/**
 * A rounded track with a fill that glides to its new value (width, not scaleX, which would squash the rounded ends of
 * a short fill; instant under reduced motion through the desk-wide rule in index.css). With `label` it is a real `progressbar`; without, decorative.
 */
export function ProgressBar({
  value,
  tone = 'foreground',
  height = 'thin',
  label,
  className = '',
}: {
  /** 0 to 1; clamped. */
  value: number;
  tone?: keyof typeof fills;
  height?: keyof typeof heights;
  label?: string;
  className?: string;
}) {
  const clamped = Math.max(0, Math.min(1, value));
  const percent = Math.round(clamped * 100);
  return (
    <span
      {...(label
        ? {
            role: 'progressbar',
            'aria-label': label,
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-valuenow': percent,
          }
        : { 'aria-hidden': true })}
      className={`block w-full overflow-hidden rounded-full bg-muted ${heights[height]} ${className}`}
    >
      <span
        className={`block h-full rounded-full ${fills[tone]}`}
        style={{
          width: `${clamped * 100}%`,
          transition: 'width var(--motion-standard) var(--ease-out), background-color var(--motion-standard)',
        }}
      />
    </span>
  );
}
