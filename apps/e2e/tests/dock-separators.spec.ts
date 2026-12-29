import type { APIRequestContext, Page } from '@playwright/test';
import { dockOf, openPalette, paletteField, settled, songSettled } from './dock.ts';
import { expect, test } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';

const json = { 'content-type': 'application/json' };
const setPlayer = (pc: APIRequestContext, gone: boolean) => pc.post(`${SERVER_URL}/__fake/player`, { data: { gone } });
const setAssistant = (pc: APIRequestContext, enabled: boolean) =>
  pc.post(`${SERVER_URL}/__fake/assistant`, { data: { enabled } });

interface SeparatorInfo {
  centerY: number;
  height: number;
  style: string;
  width: string;
  color: string;
}

interface DockGeometry {
  separators: SeparatorInfo[];
  chevronCenterY: number;
  fieldCenterY: number | null;
}

async function readDockGeometry(page: Page, expanded: boolean): Promise<DockGeometry> {
  const dock = dockOf(page);
  const chevron = dock.getByRole('button', { name: expanded ? 'Comprimi' : 'Nascondi dock', exact: true });
  await expect(chevron).toBeVisible();
  const chevronBox = await chevron.boundingBox();
  if (!chevronBox) throw new Error('chevron has no box');

  let fieldCenterY: number | null = null;
  const field = paletteField(dock);
  if ((await field.count()) > 0 && (await field.isVisible())) {
    const fieldBox = await field.boundingBox();
    if (!fieldBox) throw new Error('search field has no box');
    fieldCenterY = fieldBox.y + fieldBox.height / 2;
  }

  const separators = await page.evaluate(() => {
    const panel = document.querySelector('[data-desk-dock] .desk-dock');
    if (!panel) return [];
    return [...panel.querySelectorAll('span[aria-hidden]')]
      .filter((el) => Number.parseFloat(getComputedStyle(el).borderLeftWidth) > 0)
      .map((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          centerY: rect.y + rect.height / 2,
          height: rect.height,
          style: style.borderLeftStyle,
          width: style.borderLeftWidth,
          color: style.borderLeftColor,
        };
      });
  });

  return {
    separators,
    chevronCenterY: chevronBox.y + chevronBox.height / 2,
    fieldCenterY,
  };
}

function assertAligned(geometry: DockGeometry, expectedCount: 1 | 2, label: string) {
  expect(geometry.separators, `${label}: separator count`).toHaveLength(expectedCount);
  const [first, second] = geometry.separators;
  expect(first.style, `${label}: separator border style`).toBe('solid');
  expect(Math.abs(first.centerY - geometry.chevronCenterY), `${label}: right/only sep vs chevron`).toBeLessThanOrEqual(
    1,
  );
  if (expectedCount === 2) {
    expect(second.style, `${label}: right separator border style`).toBe(first.style);
    expect(second.width, `${label}: separator border width`).toBe(first.width);
    expect(second.color, `${label}: separator border color`).toBe(first.color);
    expect(Math.abs(second.height - first.height), `${label}: separator height delta`).toBeLessThanOrEqual(1);
    expect(Math.abs(second.centerY - geometry.chevronCenterY), `${label}: right sep vs chevron`).toBeLessThanOrEqual(1);
  }
  if (geometry.fieldCenterY !== null) {
    expect(Math.abs(geometry.fieldCenterY - geometry.chevronCenterY), `${label}: field vs chevron`).toBeLessThanOrEqual(
      1,
    );
    const right = geometry.separators[geometry.separators.length - 1];
    expect(Math.abs(right.centerY - geometry.fieldCenterY), `${label}: right sep vs field`).toBeLessThanOrEqual(1);
  }
}

async function checkDockStates(page: Page, pc: APIRequestContext, label: string, withSong: boolean) {
  await setPlayer(pc, !withSong);
  await page.goto('/desk');
  await settled(page);
  if (withSong) await songSettled(page);
  await settled(page);

  assertAligned(await readDockGeometry(page, false), 1, `${label} closed`);

  const { dock, field } = await openPalette(page);
  await settled(page);
  assertAligned(await readDockGeometry(page, true), 2, `${label} open empty`);

  await field.fill('Pomodoro');
  await expect(dock.locator('[data-inline-list]')).toBeVisible();
  await settled(page);
  assertAligned(await readDockGeometry(page, true), 2, `${label} open results`);
}

test('dock separators match and stay centered with search field and chevron across sizes', async ({ page, pc }) => {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
    { width: 3840, height: 2160 },
  ]) {
    await page.setViewportSize(viewport);
    const tag = `${viewport.width}x${viewport.height}`;
    await checkDockStates(page, pc, `${tag} song`, true);
    await checkDockStates(page, pc, `${tag} no-song`, false);
  }
});

test('dock separators stay matched and centered in ink, paper, and with assistant open', async ({ page, pc }) => {
  await setAssistant(pc, true);
  try {
    for (const theme of [
      { id: 'ink', name: 'Scuro', scheme: 'dark' },
      { id: 'paper', name: 'Chiaro', scheme: 'light' },
    ]) {
      const res = await pc.post('/trpc/theme.choose', {
        data: { choice: { id: theme.id, name: theme.name } },
        headers: json,
      });
      expect(res.ok()).toBe(true);
      await page.goto('/desk');
      await expect
        .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
        .toBe(theme.scheme);
      await songSettled(page);
      await settled(page);

      const { dock, field } = await openPalette(page);
      await field.fill('Pomodoro');
      await expect(dock.locator('[data-inline-list]')).toBeVisible();
      await settled(page);
      assertAligned(await readDockGeometry(page, true), 2, `${theme.id} open results`);

      const assistantButton = dock.getByRole('button', { name: 'Assistente', exact: true });
      await assistantButton.click();
      await expect(assistantButton).toHaveAttribute('aria-expanded', 'true');
      await settled(page);
      assertAligned(await readDockGeometry(page, true), 2, `${theme.id} assistant open`);
    }
  } finally {
    await setAssistant(pc, false);
    await pc.post('/trpc/theme.choose', { data: { choice: null }, headers: json });
  }
});
