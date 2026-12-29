import { expect, test } from './fixtures.ts';
import { restoreDesktop } from './desktop.ts';
import { dockOf } from './dock.ts';

test.afterEach(async ({ pc }) => restoreDesktop(pc));

for (const viewport of [
  { name: 'desk-1080', width: 1920, height: 1080 },
  { name: 'desk-4k', width: 3840, height: 2160 },
  { name: 'phone', width: 375, height: 812 },
]) {
  test(`Media without Musica shows the single large player and working transport (${viewport.name})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto('/desk/media');

    const surface = page.locator('[data-page-surface]');
    const player = surface.getByRole('region', { name: 'Media', exact: true });
    await expect(player).toBeVisible();
    await expect(player.getByRole('img', { name: 'Copertina di Title', exact: true })).toBeVisible();

    if (viewport.name !== 'phone') {
      const dock = dockOf(page);
      await expect(dock.locator('[data-dock-detail]')).toHaveCount(0);
      await expect(page.getByRole('img', { name: 'Copertina di Title', exact: true })).toHaveCount(1);
      const surfaceBox = await surface.boundingBox();
      const playerBox = await player.boundingBox();
      if (!surfaceBox || !playerBox) throw new Error('missing bounding boxes');
      const surfaceCenterX = surfaceBox.x + surfaceBox.width / 2;
      const playerCenterX = playerBox.x + playerBox.width / 2;
      expect(Math.abs(surfaceCenterX - playerCenterX)).toBeLessThanOrEqual(4);
    } else {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    }

    await player.getByRole('button', { name: 'Brano successivo', exact: true }).click();
    await expect(player.getByRole('img', { name: 'Copertina di Second Title', exact: true })).toBeVisible();
    await player.getByRole('button', { name: 'Brano precedente', exact: true }).click();
    await expect(player.getByRole('img', { name: 'Copertina di Title', exact: true })).toBeVisible();
    await player.getByRole('button', { name: 'Metti in pausa la musica', exact: true }).click();
    await expect(player.getByRole('button', { name: 'Riproduci musica', exact: true })).toBeVisible();
  });
}

test('Media without Musica shows the empty state when nothing plays', async ({ page }) => {
  await page.routeWebSocket(/\/trpc/, (socket) => {
    const server = socket.connectToServer();
    const ids = new Set<unknown>();
    socket.onMessage((message) => {
      const parsed: unknown = JSON.parse(message.toString());
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        if (
          typeof item === 'object' &&
          item !== null &&
          'params' in item &&
          typeof item.params === 'object' &&
          item.params !== null &&
          'path' in item.params &&
          item.params.path === 'media.onState'
        ) {
          ids.add('id' in item ? item.id : undefined);
        }
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const parsed: unknown = JSON.parse(message.toString());
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'id' in parsed &&
        ids.has(parsed.id) &&
        'result' in parsed &&
        typeof parsed.result === 'object' &&
        parsed.result !== null &&
        'type' in parsed.result &&
        parsed.result.type === 'data'
      ) {
        socket.send(JSON.stringify({ ...parsed, result: { ...parsed.result, data: null } }));
      } else {
        socket.send(message);
      }
    });
  });
  await page.goto('/desk/media');
  await expect(page.getByText('Niente in riproduzione', { exact: true })).toBeVisible();
});
