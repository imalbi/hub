import { expect, test } from './fixtures.ts';
import { contrastRatio } from './contrast.ts';
import { answerQueries } from './desktop.ts';
import { freezePomodoro } from './pomodoro-visual.ts';

// The settings list and two module pages at 4K, the size the desk is made for. The header's Pomodoro badge is the only
// thing that moves on these pages, so it is pinned like in `desk.visual.spec.ts`.
const NOW = new Date('2026-11-04T12:00:00Z');
const suffix = process.env.HUB_EXAMPLE_MODULES === '1' ? '-example' : '';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 3840, height: 2160 });
  await freezePomodoro(page);
  await page.clock.setFixedTime(NOW);
  // Whether a `.bak` exists depends on which spec of this process saved before: the restore row is not under test here.
  await page.route('**/trpc/**', async (route) => {
    const url = new URL(route.request().url());
    const paths = url.pathname.replace('/trpc/', '').split(',');
    if (
      !paths.includes('settings.config') &&
      !paths.includes('settings.modules') &&
      !paths.includes('health') &&
      !paths.includes('ia.status')
    )
      return route.continue();
    const response = await route.fetch();
    const body: unknown = await response.json();
    const decodedSearch = decodeURIComponent(url.search);
    if (Array.isArray(body))
      for (const [index, entry] of body.entries())
        if (paths[index] === 'health' && entry?.result) entry.result.data = { ok: true, uptime: 42 };
        else if (paths[index] === 'ia.status' && entry?.result)
          entry.result.data = {
            lanes: { local: true, cloud: true },
            cloud: { windowCount: 3, perMinute: 30, pausedUntil: null },
          };
        else if (paths[index] === 'settings.config' && entry?.result?.data) {
          entry.result.data.hasBackup = false;
          if (decodedSearch.includes('"module":"audio"'))
            entry.result.data.value = {
              outputs: [
                { label: 'Altoparlanti', match: 'Desktop Speakers' },
                { label: 'Cuffie', match: 'USB Headphones' },
                { label: 'Schermo', match: 'HDMI Output' },
              ],
            };
          else if (decodedSearch.includes('"module":"ia"'))
            entry.result.data.value = {
              model: 'local:qwen4-35b-a3b-compact',
              numCtx: 16384,
              parallel: 1,
              cloud: {
                mode: 'fallback',
                active: 'nvidia',
                profiles: [
                  {
                    id: 'nvidia',
                    name: 'NVIDIA',
                    url: 'https://integrate.api.nvidia.com/v1',
                    apiKey: { set: true },
                    model: 'z-ai/glm4.7',
                    perMinute: 30,
                    reasoning: 'default',
                  },
                  {
                    id: 'groq',
                    name: 'Groq',
                    url: 'https://api.groq.com/openai/v1',
                    apiKey: undefined,
                    model: '',
                    perMinute: 30,
                    reasoning: 'default',
                  },
                  {
                    id: 'gemini',
                    name: 'Gemini',
                    url: 'https://generativelanguage.googleapis.com/v1beta/openai/',
                    apiKey: undefined,
                    model: '',
                    perMinute: 30,
                    reasoning: 'default',
                  },
                ],
              },
            };
        }
    return route.fulfill({ response, json: body });
  });
});

const pages = [
  { path: '/desk/settings/pomodoro', ready: 'Durata del focus', file: 'desk-settings-module-4k.png' },
  // Populated rows guard column widths, labels and remove controls.
  { path: '/desk/settings/audio', ready: 'Uscite audio', file: 'desk-settings-rows-4k.png' },
  { path: '/desk/settings/appearance', ready: 'Vale per questo schermo', file: 'desk-settings-appearance-4k.png' },
  // The core config page: MCP and job limits, never `server`.
  { path: '/desk/settings/core', ready: 'Job simultanei', file: 'desk-settings-core-4k.png' },
  // IA cloud profiles + model lane status + local engine.
  { path: '/desk/settings/ia', ready: 'Profilo attivo', file: 'desk-settings-ia-4k.png' },
  // Calendario has no form: its page is the Persone panel (plan 196), with pinned people so test order cannot change it.
  { path: '/desk/settings/calendar', ready: 'Calendari di altri', file: 'desk-settings-calendar-4k.png' },
] as const;

const people = [
  {
    id: 'a',
    name: 'Persona A',
    tint: 'accent',
    showCalendar: true,
    showToday: true,
    showDeck: false,
    showOverview: true,
  },
  {
    id: 'b',
    name: 'Persona B',
    tint: 'accent',
    showCalendar: true,
    showToday: false,
    showDeck: false,
    showOverview: false,
  },
];

// The example module only adds a sidebar entry: one page shows it, the others would repeat the public pass.
for (const { path, ready, file } of suffix ? pages.filter((p) => p.path === '/desk/settings/core') : pages) {
  test(`${path} at 4K matches the baseline`, { tag: '@example' }, async ({ page }) => {
    if (path === '/desk/settings/calendar') await answerQueries(page, { 'calendar.people': people });
    await page.goto(path);
    await expect(page.getByText(ready).first()).toBeVisible();
    if (path === '/desk/settings/audio') {
      for (const [index, value] of ['Altoparlanti', 'Cuffie', 'Schermo'].entries()) {
        const field = page.getByRole('textbox', { name: `Nome riga ${index + 1}`, exact: true });
        await expect(field).toHaveValue(value);
        expect(await contrastRatio(field)).toBeGreaterThanOrEqual(4.5);
      }
      const last = page.getByRole('textbox', { name: 'Testo da cercare riga 3', exact: true });
      await expect(last).toHaveValue('HDMI Output');
      await last.focus();
      await page.keyboard.press('Tab');
      const remove = page.getByRole('button', { name: 'Rimuovi riga 3', exact: true });
      await expect(remove).toBeFocused();
      // The shared button shows focus as a ring (box-shadow), not an outline; unfocused it has none.
      await expect(remove).not.toHaveCSS('box-shadow', 'none');
      await page.keyboard.press('Tab');
      await expect(page.getByRole('button', { name: 'Aggiungi: Uscite audio' })).toBeFocused();
      await page.getByRole('heading', { name: 'Audio', exact: true }).click();
    }
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await page.mouse.move(0, 0);
    await expect(page).toHaveScreenshot(file.replace('.png', `${suffix}.png`), { animations: 'disabled' });
  });
}
