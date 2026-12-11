import type { ReactNode } from 'react';
import { m } from '../paraglide/messages.js';

/** Every deck screen: the safe areas (notch, sides) outside, one bottom gap that absorbs the home indicator, the page padding and the header inside. */
export function DeckFrame({ status, children }: { status?: ReactNode; children: ReactNode }) {
  // fixed inset-0, not h-dvh, plus the standalone gap: iOS home-screen apps size the viewport to the screen minus the top inset.
  return (
    <main className="fixed inset-0 -bottom-standalone-gap flex flex-col overflow-hidden pt-safe-top pr-safe-right pl-safe-left">
      <div className="flex min-h-0 flex-1 flex-col gap-xl px-md pt-md pb-deck-bottom">
        <header className="flex items-center justify-between gap-xs">
          <p className="text-label">{m.deck_title()}</p>
          <p className="text-caption text-muted-foreground">{status}</p>
        </header>
        {children}
      </div>
    </main>
  );
}
