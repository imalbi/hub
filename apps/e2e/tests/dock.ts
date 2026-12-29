import type { Locator, Page } from '@playwright/test';
import { expect } from './fixtures.ts';

export const dockOf = (page: Page) => page.getByRole('complementary', { name: /^Dock: / });

/** Opens the player bar from the dock's cover chip: on a Media page without Musica the dock rests until then. */
export async function openPlayerBar(page: Page) {
  await dockOf(page).getByRole('button', { name: 'Title', exact: true }).click();
  const player = page.getByRole('region', { name: 'Player musicale' });
  await expect(player).toBeVisible();
  return player;
}

export const paletteField = (dock: Locator) => dock.getByRole('combobox', { name: 'Chiedi o esegui' });

export async function openPalette(page: Page) {
  const dock = dockOf(page);
  await dock.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' }).click();
  const field = paletteField(dock);
  await expect(field).toBeFocused();
  return { dock, field };
}

/** The focusable controls whose box overlaps the dock's. */
export async function underDock(page: Page, dock: Locator) {
  const box = await dock.locator(':scope > div').boundingBox();
  if (!box) throw new Error('no dock box');
  return page.evaluate((rect) => {
    const selector = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';
    return [...document.querySelectorAll(selector)]
      .filter((el) => !el.closest('[data-desk-dock]'))
      .filter((el) => {
        const bounds = el.getBoundingClientRect();
        let top = bounds.top;
        let bottom = bounds.bottom;
        let parent = el.parentElement;
        while (parent) {
          if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowY)) {
            const clip = parent.getBoundingClientRect();
            top = Math.max(top, clip.top);
            bottom = Math.min(bottom, clip.bottom);
          }
          parent = parent.parentElement;
        }
        const r = { left: bounds.left, right: bounds.right, width: bounds.width, height: bounds.height, top, bottom };
        return (
          r.width > 0 &&
          bottom > top &&
          r.height > 0 &&
          r.left < rect.x + rect.width &&
          r.right > rect.x &&
          r.top < rect.y + rect.height &&
          r.bottom > rect.y
        );
      })
      .map((el) => el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 30) ?? el.tagName);
  }, box);
}

/** Finite animations still running under `selector` (spinners and pulses loop forever and never settle). */
export const animationsIn = (page: Page, selector: string) =>
  page.evaluate(
    (css) =>
      (document.querySelector(css)?.getAnimations({ subtree: true }) ?? []).filter(
        (animation) => animation.playState === 'running' && animation.effect?.getTiming().iterations !== Infinity,
      ).length,
    selector,
  );

/**
 * Marks every element on which a CSS transition or animation starts from now on. A single `animationsIn` sample can
 * miss a short one under the parallel load (it may end before the sample), the start event cannot. CSS only: Motion's
 * WAAPI animations fire no such event.
 */
export const watchAnimations = (page: Page) =>
  page.evaluate(() => {
    const mark = (event: Event) => {
      if (event.target instanceof Element) event.target.setAttribute('data-e2e-animated', '');
    };
    document.addEventListener('transitionrun', mark, true);
    document.addEventListener('animationstart', mark, true);
  });

/** Elements at or under `selector` on which a transition or animation started since `watchAnimations`. */
export const animatedIn = (page: Page, selector: string) =>
  page.locator(`${selector}[data-e2e-animated], ${selector} [data-e2e-animated]`).count();

/** Running animations inside the dock. */
export const dockAnimations = (page: Page) => animationsIn(page, '[data-desk-dock]');

/** Wait until nothing on the page is mid-animation (island morph, page fade, dock), before measuring geometry. */
export async function settled(page: Page) {
  await expect.poll(() => animationsIn(page, 'body')).toBe(0);
}

/**
 * The song arrives after the first paint and widens the dock. Its chip opens from width 0, frames after the button is
 * already "visible": wait for the wrapper to take the button's width before measuring the dock.
 */
export async function songSettled(page: Page) {
  const song = dockOf(page).getByRole('button', { name: 'Title', exact: true });
  await expect(song).toBeVisible();
  await expect
    .poll(() =>
      song.evaluate((el) => el.getBoundingClientRect().width - el.parentElement!.getBoundingClientRect().width),
    )
    .toBe(0);
}
