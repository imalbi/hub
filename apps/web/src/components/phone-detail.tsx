import { CaretLeftIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { m } from '../paraglide/messages.js';
import { HideTabBar } from '../shell/header-slot.tsx';

/** One open record on the phone, as in Posta: the zone tabs step aside and the way back sits at the top. */
export function PhoneDetail({ onBack, children }: { onBack: () => void; children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-xs pb-phone-clear">
      <HideTabBar />
      <div className="flex shrink-0 items-center pt-xs">
        <button
          // raw-button: a text back link flush with the page edge, not a pill
          type="button"
          onClick={onBack}
          className="-ml-xs flex min-h-touch cursor-pointer items-center gap-xs rounded-full px-sm text-body text-foreground hover:bg-muted focus-visible:outline focus-visible:outline-accent"
        >
          <CaretLeftIcon aria-hidden="true" className="size-icon" />
          <span>{m.page_back()}</span>
        </button>
      </div>
      {children}
    </div>
  );
}
