import { useSyncExternalStore } from 'react';

// Matches Tailwind's `md` breakpoint (48rem = 768px at the 16px base root).
// Desk fluid root scaling clamps at 16px below 1440px, so 1440/1920/3840 Desk layouts stay unaffected.
export const NARROW_MEDIA_QUERY = '(width < 48rem)';

function subscribe(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const media = window.matchMedia(NARROW_MEDIA_QUERY);
  media.addEventListener('change', onStoreChange);
  return () => media.removeEventListener('change', onStoreChange);
}

function getSnapshot(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia(NARROW_MEDIA_QUERY).matches;
}

function getServerSnapshot(): boolean {
  return false;
}

/** True when the viewport is narrower than 48rem (768px). */
export function useNarrow(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
