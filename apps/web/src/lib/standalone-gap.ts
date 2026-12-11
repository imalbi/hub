// iOS home-screen apps (viewport-fit=cover) end the web view above the home indicator, a band as tall as the
// top inset that the page cannot draw into (WebKit 301994), yet still report the bottom inset. Publish the band
// as --standalone-gap so bottom paddings can drop the inset the page never reaches; 0 where the bug does not show.
export function standaloneGap(standalone: boolean, screenHeight: number, innerHeight: number): number {
  if (!standalone) return 0;
  const gap = screenHeight - innerHeight;
  // shortcut: a gap over 80px is the keyboard or landscape, not the bug; refine if a device proves otherwise.
  return gap > 0 && gap <= 80 ? gap : 0;
}

export function trackStandaloneGap(): void {
  const query = window.matchMedia('(display-mode: standalone)');
  const update = () =>
    document.documentElement.style.setProperty(
      '--standalone-gap',
      `${standaloneGap(query.matches, screen.height, window.innerHeight)}px`,
    );
  update();
  window.addEventListener('resize', update);
}
