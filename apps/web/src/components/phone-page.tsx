import type { ReactNode } from 'react';
import { PhoneTitle } from './phone-title.tsx';

/**
 * A phone page inside a `fill` surface: the header and `pinned` stay put, the rest is the one scroller, with its bar on
 * the screen edge and its end clear of the pill. No `title` when the zone already names the page above its tabs.
 */
export function PhonePage({
  title,
  subtitle,
  actions,
  pinned,
  children,
}: {
  title?: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  pinned?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-md">
      {title !== undefined && (
        <header className="flex items-end justify-between gap-sm px-2xs pt-xs">
          <div className="min-w-0">
            <PhoneTitle>{title}</PhoneTitle>
            {subtitle}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-xs">{actions}</div>}
        </header>
      )}
      {pinned}
      <div className="-mx-md flex min-h-0 flex-1 flex-col gap-md overflow-y-auto overscroll-contain px-md pb-phone-clear *:shrink-0">
        {children}
      </div>
    </div>
  );
}
