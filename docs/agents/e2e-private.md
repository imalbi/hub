# Private pass

From `apps/e2e/AGENTS.md`; read it before touching private module e2e.

- Generic, opt-in mechanism in `playwright.config.ts`: when `HUB_E2E_PRIVATE` env var names a folder, a `private` desk project is registered with specs from that folder's `*.spec.ts` and module root (`HUB_MODULES_ROOT`) at that folder's `root/`.
- Unset, nothing changes: public `deck` and `desk` run as normal.
- No tracked file names the private module root: private specs import public test helpers (`fixtures.ts`, `hosts.ts`) by relative path.
- **Private screenshots stay with the module**: visual baselines live under its `e2e/__screenshots__/`, never in the public repository’s tracked snapshots.
- Executed via `pnpm test:e2e:private [name]` (runs against discovered private module `e2e/` folders or `HUB_E2E_PRIVATE`). With no private root or no private `e2e/` folders, it prints that and exits 0. `pnpm test:e2e` (and so `pnpm verify`) runs each private module as a queue job.
- `study/e2e/palette-records.spec.ts` (catalog private pass, moved in step 104): record groups (`study.searchRecords`). The Studio test activates `example.json` and pauses the plan in `finally`, because other specs read the Studio page without one. `palette.spec.ts` has the example-only greetings test (`hello-greetings`: "bu" finds 2, "ci" finds 5 and shows 3) and the not-listed test for unsupported schemas; `palette-regressions.spec.ts` holds the slow-old-answer test. Catalog/private: `mail/e2e/mail.spec.ts` covers Posta records and `lavoro/e2e/palette.spec.ts` covers Lavoro records.

- `palette.spec.ts` enables the assistant only on the fake server via `POST ${SERVER_URL}/__fake/assistant`, resets it in `finally`, and uses the scripted model responses for audio and danger actions.
- `catalog.spec.ts` runs in public and example modes; `catalog.visual.spec.ts` only in the public pass (the example's sidebar entry is photographed once, by `settings.visual.spec.ts` on the core page). `testing/fake-catalog.ts` implements Git and web builds without subprocesses or network access; repository/install/local collision folders stay under `RUN_TMP`. `/__fake/catalog` controls version, sync/build failures, omitted manifest entries and manual restart mode; changing restart mode rebuilds the fake server, so wait for `catalog.state.canRestart`. `tests/catalog.ts` cleans up through real catalog procedures and restores supervised mode. Close the page after waiting/unrouting its mocks before cleanup restarts the fake, or in-flight route handlers parse truncated shutdown responses.
- Catalog screenshots: the top view at 3840 and the independently scrolled module view at 1920 (it only scrolls there); scroll only `section.overflow-y-auto.scrollTop`. `scrollIntoView` also moves the shell's overflow-hidden ancestor and produces a misleading screenshot.

- Settings navigation changes also affect `desk.visual.spec.ts` baselines `desk-settings.png` and `desk-theme-editor.png` at 1920, alongside `settings.visual.spec.ts` at 4K. The former spec is public-only; `settings.visual.spec.ts` photographs the example sidebar on the core page only. Hello's calendar entries are photographed once, on the month at 4K (`calendar-month-4k-example`); week and agenda run in the public pass only.
- `pairing.spec.ts` exhausts the default query retries before pairing, then checks availability refetches without a reload. Keep the pre-pairing 401 and window marker assertions: pairing before the retries finish can conceal a missing cache invalidation.

- Core `music.spec.ts` covers the Media fallback. Music library, radio, artwork and visual specs live in the catalog module’s `e2e/`; their fake IPC/YouTube state and volume reset belong there. Studio specs and fixtures likewise belong to Study’s private pass.

- The example-only `desk-system` project reuses the three Sistema tests in `desk.visual.spec.ts`; its baselines are separate because the example adds a system row and a navigation item.

- `palette.visual.spec.ts` masks both agent-call queries because functional specs record calls in the same process. Its two-delay bounds check waits for visible content opacity before finite animations finish: the opening transition starts after two animation frames, so an initially empty animation list is not settled.
- `testing/fake.ts` allocates database, config and catalog storage once per process beneath a fresh child of `RUN_TMP`; reusing a run directory after a crash cannot reuse persistent state. Intentional in-process restart keeps that child. Scheme/power control files remain at the run root for fixture hooks.

- Specs opening fixture SQLite files use `fakeStoragePath` from `tests/hosts.ts`; `RUN_TMP` is only for shared fixture controls/files. The server publishes its chosen storage path at startup; resolving it at use time avoids a stale path during Playwright config loading.

- `scripts/test-e2e.ts` uses `HUB_MODULES_ROOT` only for private job discovery. Public and example variants keep their empty/example fixture roots, preventing configured modules from contaminating their builds.
