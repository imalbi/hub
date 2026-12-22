import { createContext, useContext, useLayoutEffect, type ReactNode } from 'react';
import { useIsPresent } from 'motion/react';
import { createPortal } from 'react-dom';

/** The end of a zone page's tab bar, where a section may put its own controls (Posta's account switch and Scrivi). */
export const TabBarSlot = createContext<HTMLElement | null>(null);

export function TabBarActions({ children }: { children: ReactNode }) {
  const slot = useContext(TabBarSlot);
  const present = useIsPresent();
  return slot && present ? createPortal(children, slot) : null;
}

export const TabBarRowSlot = createContext<HTMLElement | null>(null);

export function TabBarRow({ children }: { children: ReactNode }) {
  const slot = useContext(TabBarRowSlot);
  const present = useIsPresent();
  return slot && present ? createPortal(children, slot) : null;
}

export const TabBarHide = createContext<((hidden: boolean) => void) | null>(null);

/** While mounted the zone's tabs are hidden: on the phone an open record has its own way back and takes the whole page. */
export function HideTabBar() {
  const hide = useContext(TabBarHide);
  useLayoutEffect(() => {
    hide?.(true);
    return () => hide?.(false);
  }, [hide]);
  return null;
}
