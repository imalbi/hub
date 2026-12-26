import type { ReactNode } from 'react';

/** The name of a phone page, at its top. */
export function PhoneTitle({ className = '', children }: { className?: string; children: ReactNode }) {
  return <h1 className={`text-heading font-semibold text-foreground ${className}`}>{children}</h1>;
}
