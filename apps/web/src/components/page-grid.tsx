import type { ReactNode } from 'react';

/** The plain layout of a zone page until it gets its own design: panels in the desk's 12 columns. */
export function PageGrid({ children }: { children: ReactNode }) {
  return <div className="page-grid grid grid-cols-1 items-start gap-md md:grid-cols-12 md:gap-lg">{children}</div>;
}
