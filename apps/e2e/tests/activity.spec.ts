import type { APIRequestContext } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { restoreDesktop } from './desktop.ts';
import { SERVER_URL } from './hosts.ts';
import { dockAnimations, dockOf, settled, underDock } from './dock.ts';
import { deskRem } from './desk-scale.ts';

const player = (request: APIRequestContext, gone: boolean, name = 'spotify') =>
  request.post(`${SERVER_URL}/__fake/player`, { data: { gone, name } });
let jobId: string | undefined;
test.afterEach(async ({ pc, request }) => {
  await pc.post('/trpc/pomodoro.stop', { data: {} });
  if (jobId) await pc.post('/trpc/jobs.cancel', { data: { jobId, confirmed: true } });
  jobId = undefined;
  await player(request, false);
  await restoreDesktop(pc);
});
async function startJob(request: APIRequestContext) {
  jobId = (await (await request.post(`${SERVER_URL}/__fake/jobs`)).json()).jobId;
}

test('the dock always offers search and names only active activities', async ({ page, pc, request }) => {
  await player(request, true);
  await page.goto('/desk');
  const dock = dockOf(page);
  await expect(dock).toHaveAccessibleName('Dock: Nessuna attività in corso');
  await expect(dock.getByRole('button', { name: 'Cerca o esegui, scorciatoia Ctrl K' })).toBeVisible();
  await pc.post('/trpc/pomodoro.start', { data: {} });
  await expect(dock).toHaveAccessibleName(/^Dock: concentrazione, \d\d:\d\d$/);
  await pc.post('/trpc/pomodoro.stop', { data: {} });
  await startJob(request);
  await expect(dock).toHaveAccessibleName('Dock: 1 job');
  await pc.post('/trpc/jobs.cancel', { data: { jobId, confirmed: true } });
  await expect(dock).toHaveAccessibleName('Dock: Nessuna attività in corso');
  await player(request, false);
  await expect(dock).toHaveAccessibleName('Dock: Title');
  await pc.post('/trpc/media.playPause');
  await expect(dock).toHaveAccessibleName('Dock: Title');
  await player(request, true);
  await expect(dock).toHaveAccessibleName('Dock: Nessuna attività in corso');
});

test('two running jobs share one chip whose card lists both, each with its own cancel', async ({
  page,
  pc,
  request,
}) => {
  await player(request, true);
  await page.goto('/desk');
  await startJob(request);
  const first = jobId;
  await startJob(request);
  try {
    const dock = dockOf(page);
    await expect(dock).toHaveAccessibleName('Dock: 2 job');
    await expect(dock.getByRole('button', { name: 'fake.job', exact: true })).toHaveCount(0);
    const chip = dock.getByRole('button', { name: '2 job', exact: true });
    await expect(chip.getByText('2', { exact: true })).toBeVisible();
    await chip.click();
    await expect(chip).toHaveAttribute('aria-expanded', 'true');
    await expect(dock.getByRole('listitem')).toHaveCount(2);
    await expect(dock.getByRole('button', { name: 'Tieni premuto per annullare job' })).toHaveCount(2);
  } finally {
    await pc.post('/trpc/jobs.cancel', { data: { jobId: first, confirmed: true } });
  }
});

test('with several chips only the Pomodoro clock stays unfolded, a lone chip keeps its title', async ({
  page,
  pc,
  request,
}) => {
  await page.goto('/desk/devices');
  const dock = dockOf(page);
  const label = (name: string) => dock.getByRole('button', { name, exact: true }).locator('.dock-chip-label');
  await expect(dock).toHaveAccessibleName('Dock: Title');
  await expect(label('Title')).not.toHaveAttribute('data-folded');
  await pc.post('/trpc/pomodoro.start', { data: {} });
  await startJob(request);
  await expect(dock).toHaveAccessibleName(/^Dock: Title, concentrazione, \d\d:\d\d, 1 job$/);
  await expect(label('Title')).toHaveAttribute('data-folded', '');
  await expect(label('fake.job')).toHaveAttribute('data-folded', '');
  await expect(label('Pomodoro')).not.toHaveAttribute('data-folded');
});

test('chips switch cards, Escape folds and returns focus, controls act without navigation', async ({
  page,
  pc,
  request,
}) => {
  await page.goto('/desk/devices');
  await pc.post('/trpc/pomodoro.start', { data: {} });
  await startJob(request);
  const dock = dockOf(page);
  await expect(dock).toHaveAccessibleName(/^Dock: Title, concentrazione, \d\d:\d\d, 1 job$/);
  const timer = dock.getByRole('button', { name: 'Pomodoro', exact: true });
  await timer.click();
  await expect(timer).toHaveAttribute('aria-expanded', 'true');
  await dock.getByRole('button', { name: 'Metti in pausa', exact: true }).click();
  await expect(dock).toHaveAccessibleName(/concentrazione in pausa/);
  await expect(dock.getByRole('button', { name: 'Riprendi', exact: true })).toBeVisible();
  await dock.getByRole('button', { name: 'Title', exact: true }).click();
  await expect(timer).toHaveAttribute('aria-expanded', 'false');
  await dock.getByRole('button', { name: 'Brano successivo' }).click();
  await expect(dock.getByRole('button', { name: 'Second Title', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/desk\/devices$/);
  await page.keyboard.press('Escape');
  await expect(dock.getByRole('button', { name: 'Second Title', exact: true })).toBeFocused();
  const destinations: Array<[string, RegExp]> = [
    ['Pomodoro', /\/desk$/],
    ['fake.job', /\/desk\/system\?tab=jobs$/],
  ];
  for (const [name, url] of destinations) {
    await page.goto('/desk/devices');
    await dock.getByRole('button', { name, exact: true }).click();
    await dock.getByRole('button', { name: 'Apri', exact: true }).click();
    await expect(page).toHaveURL(url);
  }
});

test('the music chip shows the new cover when the track changes while it is mounted', async ({ page, pc }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.route('**/trpc/media.art*', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue();
  });
  await page.goto('/desk/media');
  const cover = dockOf(page).locator('[data-fade-image]').first();
  await expect(cover).toHaveCSS('opacity', '1');
  const first = await cover.locator('img').getAttribute('src');
  for (let i = 0; i < 7; i++) await pc.post('/trpc/media.next', { data: {} });
  await expect(dockOf(page).getByRole('button', { name: 'Second Title', exact: true })).toBeVisible();
  await expect(cover.locator('img')).not.toHaveAttribute('src', first ?? '');
  await expect(cover.locator('img')).toHaveAttribute('data-image-loaded', 'true');
  await expect(cover).toHaveCSS('opacity', '1');
});

test('the dock highlight takes longer to cross several chips than one', async ({ page, pc, request }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/desk/devices');
  await pc.post('/trpc/pomodoro.start', { data: {} });
  await startJob(request);
  const dock = dockOf(page);
  const chips = [
    dock.getByRole('button', { name: 'Title', exact: true }),
    dock.getByRole('button', { name: 'Pomodoro', exact: true }),
    dock.getByRole('button', { name: 'fake.job', exact: true }),
  ];
  await chips[0].click();
  await expect(chips[0]).toHaveAttribute('aria-expanded', 'true');
  await settled(page);
  // Frames from the click until the highlight stops moving: how long it travelled, in ms.
  async function travel(chip: (typeof chips)[number]) {
    const frames = page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          // Queried every frame: the highlight is a new element after each click.
          const position = () =>
            document.querySelector('[data-desk-dock] span.bg-primary.absolute')?.getBoundingClientRect().x ?? 0;
          const start = performance.now();
          let last = start;
          let x = position();
          function step(now: number) {
            const next = position();
            if (Math.abs(next - x) > 0.5) last = now;
            x = next;
            if (now - start > 1500) resolve(last - start);
            else requestAnimationFrame(step);
          }
          requestAnimationFrame(step);
        }),
    );
    await chip.click();
    return frames;
  }
  const short = await travel(chips[1]);
  await settled(page);
  await chips[0].click();
  await settled(page);
  const long = await travel(chips[2]);
  expect(long).toBeGreaterThan(short + 40);
});

for (const name of ['chromium.instance123', 'firefox', 'brave']) {
  test(`${name} never lights the music chip but Media still opens its controls`, async ({ page, request }) => {
    await player(request, false, name);
    await page.goto('/desk');
    await expect(dockOf(page)).toHaveAccessibleName('Dock: Nessuna attività in corso');
    await expect(dockOf(page).getByRole('button', { name: 'Title', exact: true })).toHaveCount(0);
    await page.goto('/desk/media');
    await expect(dockOf(page).getByRole('button', { name: 'Brano successivo' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Brano successivo' })).toHaveCount(1);
  });
}

for (const view of [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 3840, height: 2160 },
]) {
  test(`dock clears controls and rail aligns with island and dock at ${view.width}`, async ({ page, pc }) => {
    test.slow();
    await page.setViewportSize(view);
    await pc.post('/trpc/pomodoro.start', { data: {} });
    for (const path of [
      '/desk',
      '/desk/media',
      '/desk/system',
      '/desk/system?tab=jobs',
      '/desk/devices',
      '/desk/settings/appearance',
    ]) {
      await page.goto(path);
      const dock = dockOf(page);
      await expect(dock).toBeVisible();
      // Scrolling content runs under the glass dock; at the end of each scroller every control must clear it.
      // Rows that render late grow the scroller, so scroll again on each poll.
      await expect
        .poll(
          async () => {
            await page.evaluate(() => {
              for (const el of document.querySelectorAll('*'))
                if (el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(getComputedStyle(el).overflowY))
                  el.scrollTop = el.scrollHeight;
            });
            return underDock(page, dock);
          },
          { message: path },
        )
        .toEqual([]);
      const rail = (await page.getByRole('navigation', { name: 'Zone' }).boundingBox())!;
      const box = (await dock.boundingBox())!;
      const rem = deskRem(view.width);
      expect(Math.abs(rail.y / rem - 2)).toBeLessThanOrEqual(1 / rem);
      expect(Math.abs((rail.y + rail.height - box.y - box.height) / rem)).toBeLessThanOrEqual(1 / rem);
      const island = page.locator('[data-page-island]');
      if (await island.isVisible()) expect(Math.abs((await island.boundingBox())!.y - rail.y)).toBeLessThanOrEqual(1);
    }
  });
}

test('the handle restores the dock and keyboard search works while hidden', async ({ page }) => {
  await page.goto('/desk');
  const dock = dockOf(page);
  await dock.getByRole('button', { name: 'Nascondi dock', exact: true }).click();
  const handle = dock.getByRole('button', { name: /^Apri dock/ });
  await expect(handle).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dock.getByRole('button', { name: 'Nascondi dock', exact: true })).toBeFocused();
  await dock.getByRole('button', { name: 'Nascondi dock', exact: true }).click();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(dock.getByRole('combobox', { name: 'Chiedi o esegui' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Comandi' })).toHaveCount(0);
});

test('registered jobs use the Italian registry label and Modifica stays in place', async ({ page, request }) => {
  await player(request, true);
  await page.goto('/desk');
  const edit = page.getByRole('button', { name: 'Modifica', exact: true });
  await expect(edit).toBeVisible();
  await settled(page);
  const idle = await edit.boundingBox();
  jobId = (await (await request.post(`${SERVER_URL}/__fake/jobs`, { data: { action: 'audio.cycleOutput' } })).json())
    .jobId;
  await expect(dockOf(page).getByRole('button', { name: 'Cambia uscita audio', exact: true })).toBeVisible();
  expect(await edit.boundingBox()).toEqual(idle);
  await expect(dockOf(page).getByText('audio.cycleOutput', { exact: true })).toHaveCount(0);
  await page.goto('/desk/media');
  await expect(page.getByRole('button', { name: 'Modifica', exact: true })).toHaveCount(0);
});

test('under reduced motion the dock opens, folds and hides without animations', async ({ page }) => {
  await page.goto('/desk');
  const dock = dockOf(page);
  await expect(dock).toBeVisible();
  await page.keyboard.press('Control+k');
  expect(await dockAnimations(page)).toBe(0);
  await page.keyboard.press('Escape');
  expect(await dockAnimations(page)).toBe(0);
  await dock.getByRole('button', { name: 'Nascondi dock' }).click();
  expect(await dockAnimations(page)).toBe(0);
  await expect(page.getByRole('button', { name: /^Apri dock/ })).toBeVisible();
});
