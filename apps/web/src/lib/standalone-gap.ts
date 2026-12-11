// iOS home-screen apps (viewport-fit=cover) size the layout viewport to the screen minus the top inset
// but paint the full screen, leaving a band under `fixed inset-0` roots (WebKit 301994). Publish the band
// as --standalone-gap so those roots can extend over it; 0 everywhere the bug does not show.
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
