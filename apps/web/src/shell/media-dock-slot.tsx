import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useIsPresent } from 'motion/react';

/** Catalog pages inject player controls without making the shell depend on a catalog. */
export const MediaDockSlot = createContext<HTMLElement | null>(null);

export function MediaDockContents({ children }: { children: ReactNode }) {
  const slot = useContext(MediaDockSlot);
  const present = useIsPresent();
  return slot && present ? createPortal(children, slot) : null;
}

export function useSlotContent(slot: HTMLElement | null) {
  const [filled, setFilled] = useState(false);
  useLayoutEffect(() => {
    function update() {
      setFilled(!!slot?.childElementCount);
    }
    update();
    if (!slot) return;
    const observer = new MutationObserver(update);
    observer.observe(slot, { childList: true });
    return () => observer.disconnect();
  }, [slot]);
  return filled;
}
