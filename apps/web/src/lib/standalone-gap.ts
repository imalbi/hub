// iOS home-screen apps (viewport-fit=cover) end the web view above the home indicator, a band as tall as the
// top inset that the page cannot draw into (WebKit 313800, open on 2026-12-26), yet still report the bottom inset. Publish the band
// as --standalone-gap so bottom paddings can drop the inset the page never reaches; 0 where the bug does not show.
export function standaloneGap(standalone: boolean, screenHeight: number, innerHeight: number): number {
  if (!standalone) return 0;
  const gap = screenHeight - innerHeight;
  // shortcut: a gap over 80px is the keyboard or landscape, not the bug; refine if a device proves otherwise.
  return gap > 0 && gap <= 80 ? gap : 0;
}

/**
 * Around the keyboard iOS reports other heights and may send no event when it goes, while the band never moves: a
 * reading of 0 keeps the band already seen until the screen turns. Otherwise the pill stays an inset too high (2026-12-26).
 */
export function nextGap(seen: { gap: number; width: number }, gap: number, width: number) {
  return { gap: gap === 0 && width === seen.width ? seen.gap : gap, width };
}

export function trackStandaloneGap(): void {
  const query = window.matchMedia('(display-mode: standalone)');
  let seen = { gap: 0, width: window.innerWidth };
  const update = () => {
    seen = nextGap(seen, standaloneGap(query.matches, screen.height, window.innerHeight), window.innerWidth);
    document.documentElement.style.setProperty('--standalone-gap', `${seen.gap}px`);
  };
  update();
  window.addEventListener('resize', update);
}
