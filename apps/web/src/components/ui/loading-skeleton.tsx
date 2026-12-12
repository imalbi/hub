// Hub original component, introduced in 71fa8b2; see UPSTREAM.md.
/** Light passing over text that is still working: the loading line here and a preparing tool call. Still under reduced motion. */
export const SHEEN =
  'text-foreground [mask-image:linear-gradient(90deg,rgb(0_0_0/0.45)_35%,#000_50%,rgb(0_0_0/0.45)_65%)] [mask-size:200%_100%] animate-[ui-sheen_1.4s_linear_infinite] motion-reduce:animate-none motion-reduce:[mask-image:none] motion-reduce:text-foreground/70';

/** One placeholder shape: the pulse and color live here, `className` sets display, size and radius. */
export function Bone({ className = '' }: { className?: string }) {
  return <span aria-hidden="true" className={`bg-muted-foreground/20 motion-safe:animate-pulse ${className}`} />;
}

const LEADING = { dot: 'size-icon-sm rounded-full', icon: 'size-icon rounded-sm', none: '' } as const;

export function LoadingSkeleton({
  label,
  rows = 3,
  variant = 'rows',
  leading = 'none',
  trailing = 'none',
  className = '',
}: {
  label: string;
  rows?: number;
  variant?: 'rows' | 'list' | 'centered';
  /** `list` only: the mark before the text bar. */
  leading?: keyof typeof LEADING;
  /** `list` only: a pill at the end of the row. */
  trailing?: 'pill' | 'none';
  className?: string;
}) {
  if (variant === 'centered') {
    return (
      <output
        aria-label={label}
        className={`flex w-full items-center justify-center px-lg py-touch text-center motion-safe:animate-loading-in ${className}`}
      >
        <span className={`text-body ${SHEEN}`}>{label}</span>
      </output>
    );
  }

  if (variant === 'list') {
    return (
      <output aria-label={label} className={`flex flex-col motion-safe:animate-loading-in ${className}`}>
        {Array.from({ length: rows }, (_, index) => (
          <span
            key={index}
            aria-hidden="true"
            className="flex items-center gap-md border-b border-dashed border-border py-sm"
          >
            {leading !== 'none' && <Bone className={LEADING[leading]} />}
            <Bone className="h-md w-3xl rounded-sm" />
            {trailing === 'pill' && <Bone className="ml-auto h-touch w-3xl rounded-full" />}
          </span>
        ))}
      </output>
    );
  }

  return (
    <output aria-label={label} className={`flex flex-col gap-sm motion-safe:animate-loading-in ${className}`}>
      {Array.from({ length: rows }, (_, index) => (
        <Bone key={index} className="h-md w-full rounded-sm" />
      ))}
    </output>
  );
}
