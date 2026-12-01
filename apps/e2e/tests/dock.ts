import type { Locator, Page } from '@playwright/test';
import { expect } from './fixtures.ts';

export const dockOf = (page: Page) => page.getByRole('complementary', { name: /^Dock: / });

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
