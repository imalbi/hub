// Hub original component, introduced in 71fa8b2; see UPSTREAM.md.
/** Light passing over text that is still working: the loading line here and a preparing tool call. Still under reduced motion. */
export const SHEEN =
  'text-foreground [mask-image:linear-gradient(90deg,rgb(0_0_0/0.45)_35%,#000_50%,rgb(0_0_0/0.45)_65%)] [mask-size:200%_100%] animate-[ui-sheen_1.4s_linear_infinite] motion-reduce:animate-none motion-reduce:[mask-image:none] motion-reduce:text-foreground/70';

export function LoadingSkeleton({
  label,
  rows = 3,
  variant = 'rows',
  className = '',
}: {
  label: string;
  rows?: number;
  variant?: 'rows' | 'centered';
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

  return (
    <output aria-label={label} className={`flex flex-col gap-sm motion-safe:animate-loading-in ${className}`}>
      {Array.from({ length: rows }, (_, index) => (
        <span
          key={index}
          aria-hidden="true"
          className="h-md w-full rounded-sm bg-muted-foreground/20 motion-safe:animate-pulse"
        />
      ))}
    </output>
  );
}
