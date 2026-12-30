# E2E (`@hub/e2e`)

Playwright (Chromium only) against a fake server: the real server code with a fake desktop, so nothing touches the real audio, players or config. Run with `pnpm test:e2e` from the root (part of `pnpm verify`); it has no `test` script on purpose, so `pnpm test` and `pnpm check` stay fast.

## How it runs

- `playwright.config.ts` starts two `webServer`s and stops them itself: the fake server (`apps/server/src/testing/supervisor.ts`, which runs `fake.ts` as a child) and Vite (`--strictPort`, proxying `/trpc` to the fake server through `HUB_PORT`). **Every run picks two free ports and a temp folder of its own** in `tests/hosts.ts` (a child process binds two port-0 sockets, reads them, closes them; the result goes into `HUB_E2E_SERVER_PORT`, `HUB_E2E_WEB_PORT`, `HUB_E2E_TMP` for the workers and the servers, and the folder is removed on exit). Import `SERVER_URL`, `PC_URL`, `PHONE_URL`, `RUN_TMP`, `DECK_STATE` from there; never write a port or a `/tmp/hub-e2e-*` path in a spec. `reuseExistingServer: false`: a busy port is an error, never a run against `pnpm dev`.
- The fake server allows the origins of this run's Vite (`HUB_E2E_WEB_PORT`) in its fixture config; without them every WebSocket upgrade is refused with 403 and the deck shows "Connessione persa". Its fixtures (Caelestia scheme, powerstat) are written under `HUB_E2E_TMP`, which `themes.ts` reaches through `RUN_TMP`.
- **Vite keeps one dependency cache per config variant** (`HUB_VITE_CACHE`, `apps/web/node_modules/.vite-e2e/<hash of module root and example flag>`, set only for e2e). Two Vites whose config differs (the example pass and a private pass, which run together in `pnpm test:e2e`) that share `node_modules/.vite` both log "Re-optimizing dependencies because vite config has changed" and the page under test reloads: the example pairing setup then times out after 30 s. `pnpm dev` and `pnpm serve` do not set the variable and keep the default cache.
- Projects: `setup` runs `pair.setup.ts` first; `deck` (375x812, scale 3, the paired state) runs `deck.spec.ts`, `pairing.spec.ts` and `deck.visual.spec.ts`; `desk` (1920x1080) runs the desk functional and visual specs. `playwright.config.ts` explicitly lists each project's specs: register every new file there or it will not run.
- **Pairing for real, once per run**: `pair.setup.ts` opens /desk/devices, clicks Genera codice, reads the code, opens a fresh browser context on the deck, types it on the pairing screen, waits for the tiles and saves the state (token in `localStorage`) to `DECK_STATE` (`deck.json` in the run's temp folder: it belongs to that run's fake server, which starts empty, so two runs must not share it). The `deck` project reuses it through `storageState`; `pairing.spec.ts` and the unpaired visual test start empty with `test.use({ storageState: { cookies: [], origins: [] } })`.
- **PC and phone are two host names for the same machine**: `tests/hosts.ts` has `PC_URL` (`localhost`, project `desk`) and `PHONE_URL` (`127.0.0.1`, project `deck`), both on the run's Vite port. The Vite proxy keeps `Host`, and the fake server (`testing/fake.ts`) trusts only `localhost` as the PC. The `pc` and `phone` fixtures (`tests/fixtures.ts`) are the same two clients over plain HTTP. Keep new specs on the right host or they will meet a 401.
- First run on a machine or after a Playwright update: `pnpm --filter @hub/e2e exec playwright install chromium`.
- `pnpm test:e2e` runs the public pass and, next to the private pass, a second pass with `HUB_EXAMPLE_MODULES=1` in the test process only: `playwright.config.ts` then points `HUB_MODULES_ROOT` of the fake server and Vite at `modules.example/` and runs only `modules.spec.ts` and the specs listed for it, so the example travels the private-module path (server discovery plus the `@hub-private-modules` glob). The public pass uses an empty root and checks the example is absent.
- Ports are free ones picked per run, so a manual fake/Vite server can never block a run and a run never needs 4190/5190. Use the registered 4K specs for inspection, and stop servers you started by PID.
- **The fake restarts in place** (`apps/server/src/testing/fake.ts`): `settings.onRestart` closes the server, waits `HUB_E2E_RESTART_MS` (1500 by default) and builds it again from the fixture config plus `hub-e2e-config.json` in `RUN_TMP`; the core database is a file there too, so paired devices and module data survive. Top-level keys of that file replace the fixture's, so a spec must not save a public module's _slice_ (it would drop the fixture's paths or short durations): switch a module, or save a slice nothing else reads. Waiting for the page to come back needs a long timeout (the socket reconnects with a back-off); the Vite proxy logs ECONNREFUSED meanwhile, which is expected. A page that must survive a restart without reloading sets a `window` marker and checks it after.

## Writing specs

- **A spec has fixed conditions.** Every test, private modules included, gets a new fake server process, started from the data the pairing setup left (fixtures and the paired deck): the auto fixture `cleanServer` in `tests/fixtures.ts`, with no way out of it. Write everything a test needs at its start (the song playing, the search that makes a title known, the person, the setting) and no cleanup for the next test. `beforeAll` must not write to the server: the swap happens before each test and drops it.
- **Node variant (`HUB_E2E_NODE=1`)**: starts the fake server as `primary` with the paired secondary `pc-main` online, so `audio` mounts capability proxies (`server-node-mount.test.ts`). Only `pc-access.spec.ts` requires it; `node-link.spec.ts`, `node-link.visual.spec.ts`, `chat.spec.ts` and `settings.spec.ts` adapt via `expectedRole`. `node-status.spec.ts` (expects `Questo PC` / `Nodo locale`) and `primary-role.spec.ts` (expects `audio` off with `other-node`) assume standalone / unlinked primary and fail under `HUB_E2E_NODE=1`.
- The swap (`testing/supervisor.ts`): the next server is prepared while a test runs and takes the port when it ends (at the start too, if something has asked the current one anything). A prepared server writes only in its own folder; a new shared file in `fake.ts` belongs in `publishFixtures()`. A module's `e2e/root` server writes under `HUB_E2E_STORAGE` and its specs reach those files with `fakeStoragePath` (Studio's plans, Lavoro's hold flags): a path under `RUN_TMP` is shared with the server being prepared. The template is saved by `pair.setup.ts`, so `--no-deps` cannot run a clean spec. New process memory needs no reset; state outside the process or the run folder would.
- A server per test is paid in compile time, so the servers share Node's compile cache (`apps/server/node_modules/.cache/e2e-compile`): `fake.ts` writes it with `flushCompileCache()` before `ready`, because the supervisor ends it with SIGKILL and Node writes only at a clean exit.
- A wait on one of the app's own timers (a 15 s poll, the 10 s ping) moves the page's clock (`page.clock.install()` before `goto`, then `fastForward` or `runFor`), never a longer timeout: `extraction.spec.ts`, "a silent socket" in `deck.spec.ts`.
- Import `test` and `expect` from `./fixtures.ts`, never from `@playwright/test`: a spec that skips it shares its server with its neighbours.
- **No second try, random order.** `retries: 0`, and every queue run shuffles all the tests and prints its seed; `HUB_E2E_SEED=<n>` repeats that order. A test that is red now and then is a defect to find, in the test or in the app: the round that removed the second try found five of the app's (an old answer replacing a newer push in Lavoro, a drawer that took the focus from its first field, a chat that took it from the bar being typed in, a dock left open for a module that was off, a ticked Studio step back for an instant under the pointer).

- `mcp.spec.ts`, the deck confirmation test and the Agent test in `devices.spec.ts` use the fake server and `/__fake/system`; never run a real desktop action.
- Locate by role and accessible name (`getByRole('button', { name: /^Audio:/ })`, `toHaveAccessibleName`): it checks the names AGENTS.md requires. The icon of a tile is the exception, assert its intentional `svg[data-icon="play"]` / `svg[data-icon="pause"]` hook. Phosphor icons use `regular` by default; the Luci bulb uses `data-icon="lightbulb"` with `data-weight="fill"` when on and `regular` when off. Never match SVG path data.
- Wait with auto-waiting assertions, not sleeps. The connection-lost state needs a longer `timeout` (the tRPC client backs off between retries).
- A revoked or unknown token ends on the pairing screen (see `pairing.spec.ts`), not on "Connessione persa"; that state is for a dropped socket.
- Dropping the API WebSocket: use `controlSockets(page)` (`tests/sockets.ts`, call before `goto`). `page.routeWebSocket` with an instant `ws.close()` does not work: the socket opens first and the tRPC `wsClient` then skips its retry and stays dead. `context.setOffline` leaves open sockets alone. The helper must only track/refuse /trpc sockets: closing Vite's HMR socket triggers a full reload and makes the outage test race with navigation. deck.spec.ts asserts the HMR socket remains open.
- `pomodoro.spec.ts`: afterEach stops any active phase; completed history is intentionally retained.
- Headless Chromium downloads the PDF blob instead of showing its viewer, so the spec checks the blob URL, page fragment and inline response; visual Studio and Libreria baselines cover both themes at 1920 and 4K.
- `pomodoro.spec.ts` records every frame's readable time and whether a digit is rolling (`recordTimerFrames`): the first real value must not roll in from 00:00 (paused frozen state, 20 frames after it shows), and a later tick still rolls (real fake-server phase). The roll on load had made the paused baseline bistable once the page rendered before the state arrived; capture with reduced motion only to hide something that is meant to move.
- The idle-ring regression counts bright foreground pixels in a screenshot of the SVG (must be zero). The paused tile's text must stay inside its padding. These checks guard real rendered behavior, not just SVG attributes or source strings.
- Pair setup and devices.spec.ts open /desk/devices; pomodoro.spec.ts exercises core controls on /desk; the catalog Study private pass covers its full tagged panel at /desk/studio. Keep assertions on their real zone rather than restoring old overview content for a test.
- zones.spec.ts covers exact active links, all six rail destinations (Impostazioni last) and direct Studio load, number shortcuts/editable input/modifiers (the focused-button case uses the palette pill: a radio is an input and the handler skips it), saved theme/reload, SPA exit to deck/back (ink then restored paper), the fresh deck retaining its computed ink background, and real fake-server playback/output cycling (restored in finally). A paper hover test computes WCAG contrast for Salta/Ferma; the original ratio was 1:1.
- The deck has its own `ThemeProvider`, defaulting to ink and restoring `hub.theme` from that browser's storage (step 08). Assert the rendered background when checking theme isolation, not the absence of a data-theme attribute.
- contrast.ts measures rendered colors in a canvas; both rail-label and Pomodoro hover regressions require 4.5:1.
- Artwork recovery tests return null or another key once, then the valid fake cover; both must recover with one retry. A frozen Pomodoro plus page.clock verifies that visible time changes while a MutationObserver sees no updates to the phase-only polite announcement. These regressions guard against infinite freshness of failures and a screen reader announcing every second.
- `system.spec.ts` (desk) and the Sistema test in `deck.spec.ts`: consumption from the fake powerstat dir (212 W, 0,15 kWh oggi), lock and workspace buttons reach success, power off fires only after the hold. The argv of each command is a server test, the fake never runs them.
- `zone-pages.spec.ts` runs in both passes: every page has no "Modifica", no `Widget` region and no `[data-widget]` (each waits for a landmark of its page first, so "nothing here" cannot pass on an empty screen); Impostazioni shows Aspetto and a chosen theme applies; the last row of a page is fully visible with the same gutter below as above (a 500px-high viewport on Media, scrolled to the end: no clearance for a floating layer, step 20). First pass: one tab, no bar, `?tab=hello` changes nothing.
- `modules.spec.ts`: example pass has the example zone as a page, the example widget offered in Panoramica (adding and resizing each save the board, so wait for each save, not one) and Lavoro in the rail with the example section as its only tab; first pass has no Lavoro or Contatti entry and `/desk/lavoro`, `/desk/messaggi` say "Pagina non trovata".
- The tabpanel is the body inside the surface frame (`[data-page-surface]`): measure the right gutter and bottom gap on the frame, scroll the tabpanel. `widgets.spec.ts` checks Panoramica's surface and at least 16px between Modifica and the first widget; the drag test scrolls the audio widget into view first (it starts below the fold).
- Catalog Music: its private `e2e/music.spec.ts` covers every flow of the page; recent tiles come from history, which the fake cannot seed (30 s of playback), so that spec fulfils `music.history` through `answerQueries` (it intercepts every `/trpc/*` URL: a glob on the first procedure missed batches led by another one, and the devices 5/7 test flaked under load).
- The surface-bottom-gap check exempts Media (`float`: `mb-3xl`).
- Desk surfaces have no status line (step 91); measure columns against the surface. Panoramica's widget cells keep a hairline (board I1), so `zone-pages.spec.ts` checks borders only on panels outside `[data-widget]`.
- Stubs that answer `agents.localCalls` must also answer `agents.localCallsToday` (0), or the Su questo PC line depends on calls other specs made.
- The core settings sticky check scrolls the surface's section (`[data-page-surface] section.overflow-y-auto`, inside the surface body), not the desk scroller.
- Private Lavoro specs: the tab bar is inside the surface since 47c (it was above it in 47b, `ownTabs`).
- Catalog Music’s private `e2e/music.spec.ts` shares one music queue per process: radio skips songs earlier tests played, so assert the first upcoming row, not a fixed title. The thin seek bar keeps an `aria-hidden` value bubble with the same text as the elapsed time: take `.first()` for the inline time.
- `themes.spec.ts` `glassRatios` computes text on the glass over the worst ground (the glow, a black cover at the backdrop opacity, the glass alpha), reading colors through a canvas so `color-mix` values work.
- The desk project launches Chromium with `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`; the webcam spec reads `srcObject` tracks through an element handle and checks `readyState` is `ended` after close and after a route change (poll: unmount is not synchronous with the heading). The denied and missing cases override `getUserMedia` in an init script.

## Screenshots

In `docs/agents/e2e-screenshots.md`: read it before adding or updating screenshot baselines.

## Parallel run

In `docs/agents/e2e-parallel.md`: read it before touching the e2e queue, ports, shards or the lock.

## Fake hooks

- `palette-regressions.spec.ts` forwards a delayed real `media.next`: release and drain its intercepted route before `restoreDesktop`, so a later widget spec gets the fixture track regardless of shard order.

- `activity.spec.ts`: `/__fake/player` sets `{ gone: true }`; `restoreDesktop` posts `{ gone: false }`.
- `jobs.spec.ts`: `/__fake/jobs` starts a fake job; cancel it after the test. `{ clear: true }` empties the finished history, which is per process: a spec that asserts the empty list clears it first.
- `system.spec.ts`: GET `/__fake/system` reads recorded fake system calls; it does not change state.
- `system.spec.ts`: `/__fake/monitor` sets the fake output state; restore it in `finally`.
- Fake hooks (`/__fake/*`) exist only on the fake server: post to `${SERVER_URL}/__fake/...` (an absolute URL, also through the `pc` fixture), never a relative path on `pc`. `restoreDesktop` had that bug and left the player gone after any test that removed it.

## Traps when locating and waiting

In `docs/agents/e2e-traps.md`: read it before writing or fixing a spec, especially a flaky one.

## Landmarks by page

In `docs/agents/e2e-landmarks.md`: read it before writing a spec for a page.

## Private pass

In `docs/agents/e2e-private.md`: read it before touching private module e2e.

- `proposal.spec.ts` + `tests/proposal.ts` (step 195): the fake model turns "aggiungi il colloquio ..." into `calendar_add`, and every `segna ...` Post-it is now a proposal that needs `addProposal(scope, title, detail)` (tap Aggiungi). The proposal card is a fieldset (role group) named "Proposta, non ancora salvata: <label>", then "Aggiunto: <summary>". `HUB_E2E_SHOTS=<dir>` makes `proposal.spec.ts` keep its screenshots for the side-by-side check with the board.

- Calendar people (`calendar_people`) live in the fake server's core db and outlive a test: `clean` removes events, not people or their flags. A spec that changes a flag through `calendar.updatePerson` puts it back in `afterEach` (`calendar-people.spec.ts`); a visual spec that shows the people list pins `calendar.people` with `answerQueries` so test order cannot change the picture.
