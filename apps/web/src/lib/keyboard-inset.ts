// iOS Safari keeps the layout viewport when the keyboard opens, so a sheet fixed to the bottom sits under the
// keyboard. Publish the hidden band as --keyboard-inset (the visual viewport's distance from the layout bottom).
export function keyboardInset(innerHeight: number, viewportHeight: number, viewportTop: number): number {
  return Math.max(0, Math.round(innerHeight - viewportHeight - viewportTop));
}

export function trackKeyboardInset(): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const update = () =>
    document.documentElement.style.setProperty(
      '--keyboard-inset',
      `${keyboardInset(window.innerHeight, viewport.height, viewport.offsetTop)}px`,
    );
  update();
  viewport.addEventListener('resize', update);
  viewport.addEventListener('scroll', update);
}
