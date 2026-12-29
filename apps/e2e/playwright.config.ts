import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
import type { Options } from './tests/fixtures.ts';
import { DECK_STATE, PC_URL, PHONE_URL, SERVER_PORT, SERVER_URL, WEB_PORT } from './tests/hosts.ts';

// Free ports per run (see `tests/hosts.ts`), so the suite never meets `pnpm dev` or another e2e run; `reuseExistingServer:
// false` makes a collision a hard error instead of a test run against the wrong stack.
const examples = process.env.HUB_EXAMPLE_MODULES === '1';
const privateFolder = process.env.HUB_E2E_PRIVATE;
const skipVisual = process.env.HUB_E2E_SKIP_VISUAL === '1';
// Every spec gets a clean fake server (`cleanServer` in `tests/fixtures.ts`); a private module only once it is listed here.
const cleanModules = [
  'music',
  'weather',
  'sites',
  'sviluppo',
  'hue',
  'mail',
  'study',
  'lavoro',
  'relazioni',
  'passaggi',
  'insieme',
];
const cleanServer = privateFolder === undefined || cleanModules.includes(basename(dirname(privateFolder)));
// Example mode loads modules.example through the private-module root, the same path a private module takes
// (a root the web glob never reached once went unnoticed because only the example-only branch was exercised).
const moduleRoot =
  process.env.HUB_MODULES_ROOT ??
  (privateFolder
    ? join(privateFolder, 'root')
    : examples
      ? fileURLToPath(new URL('../../modules.example', import.meta.url))
      : '/tmp/hub-e2e-no-modules');
// The fake server reads HUB_E2E_* from this process's environment (set by `tests/hosts.ts`); the Vite proxy reads HUB_PORT.
const serverEnv = {
  HUB_PORT: String(SERVER_PORT),
  HUB_MODULES_ROOT: moduleRoot,
  HUB_EXAMPLE_MODULES: '0',
  ...(process.env.HUB_E2E_NODE ? { HUB_E2E_NODE: process.env.HUB_E2E_NODE } : {}),
};
// Vite keeps its optimized-dependency cache per project; two runs whose config differs (module root, example flag) that
// share it keep invalidating each other's, which reloads the page under a test and fails its in-flight requests.
// A cache per variant is shared only by runs with the same config (the public shards), and stays warm between runs.
const variant = createHash('sha1').update(`${moduleRoot}|${examples}`).digest('hex').slice(0, 8);
const viteEnv = {
  ...serverEnv,
  HUB_VITE_CACHE: fileURLToPath(new URL(`../web/node_modules/.vite-e2e/${variant}`, import.meta.url)),
};
const deckViewport = { viewport: { width: 375, height: 812 }, deviceScaleFactor: 3 };

const deskUse = {
  baseURL: PC_URL,
  viewport: { width: 1920, height: 1080 },
  // Chromium's own fake camera and microphone, with the permission prompt answered: the webcam preview runs for real.
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
};

export default defineConfig<Options>({
  testDir: './tests',
  // Set per job by `scripts/test-e2e.ts`: Playwright empties this folder at its start.
  outputDir: `./test-results/${process.env.HUB_E2E_ARTIFACTS ?? ''}`,
  // The fake desktop is one shared state: tests that change it put it back, and run one at a time.
  workers: 1,
  fullyParallel: false,
  forbidOnly: true,
  // A test that fails and then passes is reported as flaky, not failed: the run lists it and the gate stays green.
  // Fix or remove the listed flaky tests in a batch; never raise this to hide a real failure.
  retries: 1,
  // Functional specs also hold inline `toHaveScreenshot` assertions that differ slightly across Linux distros on CI.
  testIgnore: skipVisual ? '**/*.visual.spec.ts' : undefined,
  ignoreSnapshots: skipVisual,
  snapshotPathTemplate: '__screenshots__{/projectName}/{arg}{ext}',
  expect: { toHaveScreenshot: { stylePath: fileURLToPath(new URL('./screenshot.css', import.meta.url)) } },
  // Chromium for all: Safari is the deck's real browser, but layout and logic regressions show up here too.
  // Reduced motion by default: no capture or measurement lands mid-animation. A spec about motion itself opts out with
  // page.emulateMedia({ reducedMotion: 'no-preference' }) before loading.
  use: { browserName: 'chromium', reducedMotion: 'reduce', cleanServer },
  projects: [
    // Pairs a deck for real once (desk makes the code, the pairing screen redeems it); the others reuse its token.
    { name: 'setup', testMatch: 'pair.setup.ts' },
    {
      name: 'deck',
      dependencies: ['setup'],
      testMatch: privateFolder
        ? []
        : examples
          ? ['deck.spec.ts', 'deck.visual.spec.ts']
          : [
              'deck.spec.ts',
              'deck-personalization.spec.ts',
              'pairing.spec.ts',
              'deck.visual.spec.ts',
              'audio-error.spec.ts',
              'wake.spec.ts',
            ],
      use: { baseURL: PHONE_URL, storageState: DECK_STATE, ...deckViewport },
    },
    {
      name: 'desk',
      dependencies: ['setup'],
      testMatch: privateFolder
        ? []
        : examples
          ? // Only specs whose result changes with a module installed; the rest would repeat the public pass.
            [
              'modules.spec.ts',
              'settings.spec.ts',
              'settings.visual.spec.ts',
              'zone-pages.spec.ts',
              'palette.spec.ts',
              'search.spec.ts',
              'widgets.spec.ts',
              'devices.spec.ts',
              'calendar.visual.spec.ts',
              'notes.visual.spec.ts',
            ]
          : [
              'clean-server.spec.ts',
              'received-shifts.spec.ts',
              'palette.spec.ts',
              'search.spec.ts',
              'assistant-panel.spec.ts',
              'assistant-history.spec.ts',
              'inbox-replies.spec.ts',
              'inbox-slide.spec.ts',
              'voice.spec.ts',
              'voice.visual.spec.ts',
              'extraction.spec.ts',
              'palette-regressions.spec.ts',
              'palette.visual.spec.ts',
              'dock-separators.spec.ts',
              'zone-pages.spec.ts',
              'modules.spec.ts',
              'desk.spec.ts',
              'shortcuts.spec.ts',
              'devices.spec.ts',
              'layout-stability.spec.ts',
              'mcp.spec.ts',
              'desk.visual.spec.ts',
              'pomodoro.spec.ts',
              'zones.spec.ts',
              'design.spec.ts',
              'scrollbar-edge.spec.ts',
              'activity.spec.ts',
              'themes.spec.ts',
              'widgets.spec.ts',
              'brief.spec.ts',
              'brief.visual.spec.ts',
              'widgets-align.spec.ts',
              'calendar-widget.spec.ts',
              'notes.spec.ts',
              'notes.visual.spec.ts',
              'calendar.spec.ts',
              'calendar-live.spec.ts',
              'calendar-day-notes.spec.ts',
              'calendar.visual.spec.ts',
              'calendar-views.spec.ts',
              'calendar-views.visual.spec.ts',
              'calendar-drag.spec.ts',
              'calendar-people.spec.ts',
              'calendar-event-people.spec.ts',
              'calendar-series.spec.ts',
              'day-field.spec.ts',
              'today.spec.ts',
              'jobs.spec.ts',
              'schedules.spec.ts',
              'system.spec.ts',
              'system-phone.spec.ts',
              'audio-error.spec.ts',
              'music.spec.ts',
              'media-fallback.spec.ts',
              'settings.spec.ts',
              'privacy.spec.ts',
              'primary-role.spec.ts',
              'node-status.spec.ts',
              'node-link.spec.ts',
              'node-link.visual.spec.ts',
              'pc-access.spec.ts',
              'catalog.spec.ts',
              'catalog.visual.spec.ts',
              'security.spec.ts',
              'owner-desk.spec.ts',
              'chat.spec.ts',
              'phone-voice.spec.ts',
              'chat-cloud.spec.ts',
              'phone-desk.spec.ts',
              'phone-errors.spec.ts',
              'swipe-rows.spec.ts',
              'hold-rows.spec.ts',
              'proposal.spec.ts',
              'proposal-see.spec.ts',
              'query-error.spec.ts',
              'loading.spec.ts',
              'kept.spec.ts',
              'settings.visual.spec.ts',
            ],
      use: deskUse,
    },
    ...(examples
      ? [
          {
            name: 'desk-system',
            dependencies: ['setup'],
            testMatch: 'desk.visual.spec.ts',
            grep: /Sistema/,
            use: deskUse,
          },
        ]
      : []),
    ...(privateFolder
      ? [
          {
            name: 'private',
            dependencies: ['setup'],
            testDir: privateFolder,
            testMatch: '*.spec.ts',
            snapshotPathTemplate: join(privateFolder, '__screenshots__{/projectName}/{arg}{ext}'),
            use: deskUse,
          },
        ]
      : []),
  ],
  webServer: [
    {
      command: 'node ../server/src/testing/supervisor.ts',
      env: serverEnv,
      // The fake answers 401 here (not the PC), which counts as up.
      url: `${SERVER_URL}/trpc/health`,
      reuseExistingServer: false,
    },
    {
      // `HUB_E2E_DIST` (set by `scripts/test-e2e.ts`) serves a build made once for this variant; without it, a dev server.
      command: `pnpm --filter @hub/web exec vite ${
        process.env.HUB_E2E_DIST ? `preview --outDir ${process.env.HUB_E2E_DIST}` : ''
      } --host 127.0.0.1 --port ${WEB_PORT} --strictPort`,
      env: viteEnv,
      url: PHONE_URL,
      reuseExistingServer: false,
    },
  ],
});
