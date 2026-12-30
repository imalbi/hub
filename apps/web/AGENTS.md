# Web (`@hub/web`)

React 19 SPA built with Vite. In dev, `/trpc` is proxied to the server (`vite.config.ts`). Two layouts: `/desk` (4K dashboard) and `/deck` (iPhone X PWA, 375x812, no scroll, dark).

Browser floor: Safari 16.4. The Deck iPhone X stops at iOS 16 (16.7), which is also Tailwind v4's floor. This project's Baseline target is Baseline 2022. One bundle serves every page, so a newer feature (popover, View Transitions, anchor positioning, `field-sizing`, `light-dark()`, `@starting-style`) ships only with a fallback that still works on the Deck.

- `vite.config.ts`: HTML hooks injecting inline module imports run with `order: 'pre'`, so Vite rewrites bare imports before the browser sees them. The example settings post-it regression rejects unresolved imports via its console/page-error assertions.

Notes about one module live in `AGENTS.md` inside that module's folder (`src/modules/<name>/` and the folders named below). Read the one for every module you touch.

`src/modules/devices/`, `src/components/ui/`, `src/modules/media/`, `src/modules/pomodoro/`, `src/shell/`, `src/modules/audio/`, `src/theme/`, `src/settings/`, `src/modules/system/`, `src/modules/jobs/`, `src/modules/notes/`, `src/modules/calendar/`.

Every form field is a component from `components/ui` (`Input`, `Textarea`, `Select`, `PillSelect`, `StepperInput`); `pnpm lint` refuses a hand-written one, unless a `raw-field: <reason>` comment says why.

Shared logic, before writing it again: a text that saves itself is `lib/use-autosave.ts` (the draft stays until the save is done, one save at a time, only a waiting text is sent on the way out); a request that follows typing goes through `useDebouncedValue` of `@mantine/hooks` (`useDeferredValue` still asks at every key); look in that library before writing a DOM hook, and wrap one that returns the same mutable object (`useTextSelection`) in a small `'use no memo'` hook, or the React Compiler keeps its first value; a keyboard shortcut goes through `@tanstack/react-hotkeys`, read `docs/agents/web-shortcuts.md` first.

A pill button is `ActionButton`, `Button` or `IconButton` from `components/ui`; `pnpm lint` refuses a hand-written `<button>` with `rounded-full`, in its own tag or in a string constant its `className` reads (same file or relative import), unless a `raw-button: <reason>` comment says why. A class built by a function or an object map slips past it: check those by eye.

## Desk layers and scrolling

In `docs/agents/web-desk-layers.md`: read it before touching desk layering, overlays or scroll containers.

- **Scrollbars at the card edge (2026-12-21, plan 253):** a scroller inside a padded card must never leave its bar inset by the card padding. Give the scroller a negative right margin equal to the card's right padding and the same padding back inside (e.g., `-mr-lg pr-lg`, or `-mr-lg pr-xl` when it already had `pr-xs`), and clip the rounded card with the `clip-card` utility (`index.css`), so the bar lands on the card edge and the content stays at the same x position.
- **Phone scrollers reach the screen edge (owner, 2026-12-27):** a `fill` page sits inside the `px-md` of `PageSurface`, so its own scroller takes `-mx-md px-md` (never `w-full`, which ignores the margins); without it the bar runs over the cards. Guarded in `phone-desk.spec.ts`.
- **No popovers on a phone (owner, 2026-12-27):** `ui/popover.tsx` turns into a bottom `Sheet` under 48rem by itself; do not place a floating panel by hand there.
- **Hold-row sheet stays outside the row (`components/hold-row.tsx`, `use-hold-row.ts`, `index.css`):** `HoldRow` renders `<Sheet>` as a sibling of `.hold-row` so iOS `user-select: none` / `-webkit-touch-callout: none` and capture-phase click suppression never leak into the dialog. Holds cancel on `>= 7 px` movement or while `data-moving`/`data-open` is active so they never collide with `SwipeActions`.
- A phone page shows its name once, with `PhoneTitle`: `ZoneTabs` puts it above the tabs (`PhoneZoneTitle`), a page without tabs writes its own. A page that brings its own tab bar (Lavoro) adds `PhoneZoneTitle` itself; a page that can be either (Dispositivi) checks `TabBarHide`.
- A phone page is a `fill` surface holding `PhonePage` (`components/phone-page.tsx`): header and `pinned` stay put, the rest is the one scroller. Do not copy its scroll classes into a page: the copies are how the scrollbar fix had to be applied page by page. A `ZoneTabs` page passes no `title`.
- A level on the phone (volume, brightness) is `components/level-slider.tsx`: `LevelRow` in a list, `LevelSlider` behind a tile, switches that belong to it in `actions` (`modules/audio/level-actions.tsx`). The pill moves relative to the finger, a tap never jumps it, one write per gesture. Position bars and filters stay horizontal; the desk keeps `ui/slider.tsx`.

## Where files go

```
src/
  main.tsx, index.css, routeTree.gen.ts
  routes/      file routes only: compose shell and module components, no logic of their own
  shell/       the frame around modules: desk.tsx (DeskShell), rail, zones.ts, zone-page.tsx, zone-sections.ts, widgets.ts, widget-board.tsx (Panoramica), command-palette.tsx, header-slot.tsx, backdrop, dock.tsx + dock-items.tsx (DeskDock), media-dock-slot.tsx, deck-frame, pages.ts, deck-pages.tsx, use-layout
  theme/       theme.tsx (ThemeProvider), themes.ts, contrast.ts (+ test), theme-panel.tsx (Aspetto picker and editor)
  lib/         trpc.ts, auth.ts, auth-link.ts, use-now.ts, widget-size.ts, zone-search.ts: client plumbing used everywhere
  components/  flat list of shared primitives (panel, tile, registry-button, zone-tabs, page-grid); ui/ = Hairline sources
  modules/<name>/  everything one module shows: desk-panel.tsx, deck-tile.tsx, use-<name>.ts, its provider
```

- `lib/day.ts` (`localDay`, `addDays`, `dayDate`) and `lib/parse-day.ts` (`parseDay(text, today, direction)`: the words for the past read the same either way; a bare weekday or a year-less date is the next one in `future`, the last one in `past`) are shared by Post-it and catalog modules.

- A day is picked with `components/day-field.tsx` (`DayField`, `YYYY-MM-DD` or `''`), never `<input type="date">`: the picker opens in the flow, Escape closes only it, and specs type the day with `apps/e2e/tests/day-field.ts` `pickDay`. Put it in a column, not in half a row: the calendar needs seven touch cells.
- A file used by one module lives in that module. It moves to `components/` (UI) or `lib/` (logic) only when a second module uses it. `shell/` never holds module content.
- Flat: at most two folder levels under `src/` (`modules/pomodoro/desk-panel.tsx`); `components/ui/` is the only deeper folder. No folder per component.
- A small piece used by one component stays in that component's file; it gets its own file in the module when a second file needs it or the file passes about 250 lines. No abstraction for later.
- No `index.ts` barrels: import from the defining file. One main export per file, file named after its role in kebab case (`desk-panel.tsx`, `deck-tile.tsx`); hooks are `use-*.ts`. Exported names stay descriptive (`PomodoroPanel`).

## Routing: TanStack Router (file-based)

In `docs/agents/web-routing.md`: read it before adding or changing a route, a search param, the router plugin or the layout hook.

## Data: tRPC + TanStack Query

In `docs/agents/web-data.md`: read it before touching tRPC queries or mutations, subscriptions, the auth token, the socket or the connection-lost state.

- **Query error safety net (`QueryCache.onError` in `src/main.tsx`, `src/lib/query-error.ts`):** a first-load query failure raises one shared error toast (`id: 'query-error'`), skipping refreshes over existing data, `peer_offline`, `UNAUTHORIZED`, `FORBIDDEN` and transport failures without a tRPC code. Pass `meta: { inlineError: true }` (typed via TanStack's `Register`) on any query whose component already renders its own error UI; leave silent queries unmarked so they get the toast.
- **Query cache defaults (`src/main.tsx`, `src/lib/refresh-after-action.ts`):** `staleTime` defaults to 30 s (`DEFAULT_STALE_TIME_MS`); `registry.list` is set once via `queryClient.setQueryDefaults` to 5 min (`REGISTRY_LIST_STALE_TIME_MS`). Explicit invalidation, `refetchInterval` and mutations still update data regardless of `staleTime`.
- **When to write `staleTime: 0`:** only for queries whose data changes outside the page (another device, another program, or a server schedule) with no subscription, poll or invalidation, always with a short comment saying why. `fetchQuery` follows the default too: a read behind a button ("Aggiorna") needs `staleTime: 0`, or it answers from the cache.
- **Refresh after an action (`src/lib/refresh-after-action.ts`):** assistant, voice, palette and inbox thread use `refreshAfterAction(queryClient)` (skips `registry.list` and record/module searches) and `answerMayHaveWritten(answer, registryByPath)` (question-only and non-write answers refresh only the conversation; unknown steps count as writes). Do not add new key-less `invalidateQueries()` calls outside settings, restart and pairing, which can change modules and permissions.

## Styling: Tailwind v4 + design tokens

- **One rule for the two faces (owner, 2026-11-17):** JetBrains Mono only for figures that change: `text-readout` (a large figure: clock, timer, percentages, counts) and `text-figure` (a small one: a unit, the day line's hours, the status line, Studio's step numbers). Every label, title and state, machine ones included, is Urbanist: `text-caps` (small capitals) or the type roles. Code the owner reads or copies (a command, a JSON setting) is `text-code`. `lint:tokens` fails on a hand-written `font-mono` or `uppercase` class outside `components/ui/` (small capitals are `text-caps`). The boards of step 68 drew labels in mono; the owner found the mix incoherent once built ("robe slegate"), so the rule replaced them. `Ticks` represents discrete counts, not continuous progress.

- Never key a rule on a theme name (`[data-theme='paper'] .x`); add a variable instead.
- Theme changes glide: the color variables are registered with `@property` (`<color>`, end of `index.css`) and `html` transitions them over `--motion-standard`, so the browser interpolates every color and a change in mid-glide starts from the current one.
- A new color variable used by themes must be registered there too. Hover previews start after the pointer rests 200 ms on a card.
- `rounded-panel` does not exist (radii are sm..xl); a wrong radius name compiles to nothing.
- Tailwind `max-w-md` resolves to this project’s 1rem spacing token, so use named width tokens such as `max-w-dialog-md` for forms.
- Tailwind v4 adds `content` to `after:` itself: the token guard rejects `after:content-['']` and `aria-[...]` variants, use a conditional class.

Tailwind v4 through `@tailwindcss/vite`, no config file. All tokens live in `src/index.css`, with the reasoning for each scale in comments there. Tailwind's default scales are switched off (`--spacing: initial`, `--text-*: initial`...), so only named steps exist and an off-scale value does not compile.

- **Spacing** (4px base, rem): `3xs 2xs xs sm md lg xl 2xl 3xl 4xl`, chosen by relationship, not by eye: `xs` icon to label, `sm` rows of a list, `md` deck tile padding and related items, `lg` desk panel padding and gap between panels, `xl` between sections, `2xl`+ page margins. Fixed boxes: `touch` (44px minimum target), `icon-sm`, `icon`, `icon-lg`.
- **Type roles**, each with its own line height, tracking and weight: `text-caption`, `text-label`, `text-body`, `text-title`, `text-heading`, `text-display`, `text-hero` (major third scale). Pick a role; never set `leading-*`, `tracking-*` or `font-*` weight by hand to fake a new one. Numbers that change use `tabular-nums`.
- **Radii** `sm md lg xl full`: a shape inside another steps down one level so corners stay concentric (panel `xl`, card inside `lg`, control inside `md`).
- **Colors** only through semantic tokens with shadcn names (`bg-background`, `bg-surface`, `text-muted-foreground`, `border-border`, `bg-primary`, `text-accent`...). Themes are value sets on `[data-theme]`; see "Themes".
- **Desk scaling**: `html[data-layout="desk"]` sets a fluid root, `clamp(100%, round(calc(100% + (100vw - 1440px) / 60), 1px), 150%)` (rounded to whole px: unrounded, Chromium gave 16.0001px and every built size carried the fraction): 150% from 1920px wide up (the 3840px desk at scale 1 and the 1920 e2e pass), sliding to 100% at 1440px so a narrow window keeps the 4K proportions (plan 161 C4, level 1). Everything is in rem, so the whole system scales together. Tune that one rule after looking at the real monitor, never individual sizes. A fixed px floor is needed only where a rem size must not drop under a hard minimum (the compact rail keeps `max(var(--spacing-xl), 44px)`).
- **No arbitrary values**: `p-[13px]`, `text-[#fff]` and friends are rejected by `pnpm --filter @hub/web lint:tokens` (part of `pnpm lint`). A missing value becomes a new token with a reason, not a one-off. The vendored shadcn/Hairline components in `src/components/ui/` are excluded from the guard; map their sizes onto these tokens.
- **Private modules and Tailwind.** Source detection covers `apps/web` only, so `index.css` names the private root with an `@source` (a discovery point, see the root `AGENTS.md`); without it a utility used only by a private module's `ui.tsx` generates no CSS and fails silently (`w-touch` squeezed the Lavoro icon buttons to their icon until 16g2). A clone without the folder builds unchanged. <!-- guard-private: allow Repository-local module directory -->
- Font: Urbanist (variable, OFL, self-hosted via `@fontsource-variable/urbanist`), provisional until the font decision in the design doc is closed.
- Third-party notices: `vite build` writes `dist/third-party-licenses.md` (served at `/third-party-licenses.md`) from exactly the packages in the bundle (`build.license` in `vite.config.ts`, with license texts). Vite skips code outside `node_modules` and packages that arrive only through CSS, so `extraNotices` in the same file appends the Urbanist OFL and the vendored Hairline MIT; a new self-hosted font, CSS-only package or vendored source goes in that list. `rough-notation` (0.5.1, exact, MIT, for the Lavoro detail marks) is collected by the build, but it ships `roughjs` inlined, which the bundler does not see: its notice is `third-party/roughjs-LICENSE`, listed in `extraNotices`.
- Components come from Hairline UI via the shadcn CLI (`npx shadcn@latest add https://hairlineui.com/r/<name>.json`). Generated component code is ours to edit.

## Aesthetic

- Mono for figures only (see Styling); Urbanist for everything else. Never invent a metric.

- Neutrals only, one theme accent for active state and the main figure; other color comes from cover art and photos. Keep the font, Urbanist, and a few weight roles; main figures are large and light.
- Borders are low-opacity 1px hairlines; separators inside panels are dashed. Panels use large radii, nested shapes step down one radius, controls/nav/filters/badges/player are pills. Lots of air and few elements per panel.
- Nav and player float above content and may overlap a panel edge. Only those layers use `.desk-glass`: translucent surface, backdrop blur and hairline, on every theme (70% light glass in paper); Vetro off makes it solid. Panels stay `bg-surface`. Media backdrop uses blurred/darkened cover art; other zones use a quiet radial gradient (tinted by the accent in light themes).
- Charts are greyscale, with the current value solid or in the accent. Do not invent metrics or player features the server cannot provide.
- State changes get short, purposeful motion: selection slides, labels reveal, numbers roll, icons morph. Nothing loops without purpose; the rail's connection dot pings while connected, stopping on disconnection/reduced motion (`shell/rail.tsx`). Reduced motion makes transitions instant, including WAAPI icon transitions.
- Phone prompt (`shell/phone-composer.tsx`, board ChatBoxA, 2026-12-27): with text and focus only Send stays; page chip and microphone come back when the field is empty, and the chip also when the keyboard closes, or a draft would lock the owner on the page. The text takes its final width at once and only the box height and a `translateX` animate: animating the padding would rewrap lines and spoil the height measure. Send refuses the focus on tap, or the chip would come back and move the layout under the finger. `--phone-pill-extra` on `html` tells `--spacing-phone-clear` and the page fade how much taller the pill is; `useStickToBottom` keeps the last message above it.
- A new chat message answers an open question only when it is the last turn and under an hour old (`shell/chat-days.ts` `openQuestion`): a message was once read as the answer to a question of three days before.
- Every UI step compares its new baselines with the hub references by eye and writes one comparison line per screen in its plan Progress, stating what matches and what deliberately differs.

## Hairline components

In `docs/agents/web-hairline.md`: read it before adding or changing a Hairline/ui component.

## Deck tiles

In `docs/agents/web-deck-tiles.md`: read it before touching the deck or its tiles.

## Copy: Paraglide, Italian only

- the inlang message-format key for several selectors is `"a=one, b=*"`, comma separated, a space makes only the first selector count

- The UI is Italian only, by choice: there is no English locale and none is planned. Paraglide is used to keep copy out of components and in one place, not to translate.
- `project.inlang/settings.json` has the single locale `it`; messages live in `messages/it.json`. Every user-facing string goes through `m.key()` from `src/paraglide/messages.js`, never hardcoded.
- Keys are snake_case English (`server_up`), values Italian, parameters in braces (`{seconds}`). Code, identifiers and comments stay English.
- Private modules keep Italian copy next to them as a plain object (the approved step 11 design); public module message files join Paraglide through individual paths listed by hand in `project.inlang/settings.json`.
- `src/paraglide/` is generated (Vite plugin in dev, `pnpm --filter @hub/web i18n` before typecheck) and gitignored: never edit it. Its options live in `project.inlang/paraglide.config.js`, read by both writers: keep an `outputStructure` Node can load (`src/paraglide-output.test.ts`), or a dev server or e2e run turns `pnpm check` red.

## No magic values

- Sizes, spacing, radii, colors, durations and font sizes come from theme tokens or the Tailwind scale, never inline literals. If a value is missing, add a token in `src/index.css` and reuse it; a per-file `const SIZE = 24` is a second source of truth that drifts.
- Before building a component, check `src/components/` (and Hairline UI) for one to reuse or extend.

## Conventions

- Never put a path or any unbreakable string in a `flex` row without `min-w-0`: it pushed the `ml-auto` button over the next column (step 43b).
- `TextMorph` duplicates button text, so e2e reads `aria-label`, not `toHaveText`.
- Do not flip a button's `type` between `button` and `submit` on click (React flips it before the default action, the click then submits): render two elements.
- a hook returned as an object must use arrow properties (`setView: (v) => ...`) or the type-aware lint flags the destructured method as unbound.

- `lib/persist.ts` opens the app with the last data seen: queries listed in `lib/kept.ts` or a module's `keeps` go to IndexedDB for 7 days, are restored before the first render, and `useKeptNote` marks them until a fresh answer arrives. The copy is dropped on a new build, on a token change and on any damage. A gate that waits for the server before rendering must let `openedWithCopy()` through, or the copy never shows (`routes/desk.tsx`).
- `lib/use-now.ts` (`useNow(target | 'clock' | null, offset?)`) is the one clock: a `useSyncExternalStore` whose snapshot is the second on screen, with a timeout per caller on the next whole second of the time left (or of the clock); `null` schedules nothing. Never tick with `setInterval` or read `Date.now()` in render.

- Function components and named exports.
- Relative imports keep the `.tsx`/`.ts` extension, like the server.
- Touch targets on the deck at least 44px; icon-only buttons carry an accessible label (`aria-label`). Every action button shows pending, done and error states.
- Destructive actions use `components/hold-button.tsx` (`HoldButton`), never a single tap: a wrapper over Hairline `hold-to-confirm` with 800 ms, Italian labels and hint (the vendored component got a `hint` prop for it), an accessible name that says it needs a hold. Its `onConfirm` passes `confirmed: true`, which the server requires for every `danger` mutation (`devices.revoke`, `theme.delete`, `system.suspend/reboot/powerOff`). `outline` gives the quiet pill for a row of several (the power actions); the vendored component got `variant` for it and `min-h-touch` in place of an `h-11` that the token scale does not compile. On the deck the same hold is `components/hold-tile.tsx` (`HoldTile`): tile shape, ring around the icon, built on the vendored `useHoldConfirm`.
- **React Compiler is on** (`vite.config.ts`: `react({ compiler })`, the Rust port in `oxc-transform-react`, which plugin-react still marks experimental; the owner chose it on 2026-12-30: a build takes 2 s instead of 13 and the same components are compiled). No hand-written `useMemo`, `useCallback` or `memo`; if one is truly needed, a comment says why. Vendored Hairline files keep theirs as shipped. `HUB_COMPILER_LOG=1 pnpm --filter @hub/web build` lists components the compiler skips, with the reason (a disabled React lint rule, a `try` with `finally` or without `catch`, a computed object key, a ternary inside a logical test); run it instead of trusting a list here (on 2026-11-16 it named 19 public files, ten of them in `components/ui/`, plus private ones). A skipped component runs uncompiled and correctly. Never read the DOM or other outside state during render (computed styles, sizes, `Date.now()`): the compiler memoizes it and it goes stale. Read it with `useSyncExternalStore` (the widget board's grid metrics are the example).
- **Effects only synchronize with something outside React** (the DOM outside the component, timers, sockets, `localStorage`, `matchMedia`). A value computed from props or state is computed during render; a reaction to a user action happens in that event's handler, including updating a parent or a context (call its setter next to your own `setState`, never from an effect that watches your state). oxlint enforces the first two (`react/set-state-in-effect`, `react/no-deriving-state-in-effects`) but cannot see a context or prop setter called from an effect: that case is on review. A cleanup-only effect (reset on unmount) is fine. See react.dev "You Might Not Need an Effect".

## Comparing with a board

- Rem scale: the desk root is 150% from 1920px wide up, so `1rem` is 24px built there (16px at 1440). The older boards (O2, B47, AltC) were drawn in unscaled px, so built is 1.5x theirs (rail button 66 vs 44); the 47c board (`Main.dc.html`, tabs inside, ball, panel) is drawn in built px at 1920 already: compare it 1:1. Say which kind a board is before comparing numbers.

## Desk zones and panels

In `docs/agents/web-desk-zones.md`: read it before adding or changing a desk page, zone or panel.

## Widgets (Panoramica)

In `docs/agents/web-widgets.md`: read it before touching widgets or the Panoramica board.

## Module clients

In `docs/agents/web-module-clients.md`: read it before touching a module's web client or ui.tsx.

## Modules that are off

In `docs/agents/web-modules-off.md`: read it before touching module availability, disabled-module UI or the PC-off state of modules served by the PC.

## Themes

In `docs/agents/web-themes.md`: read it before touching themes or theme tokens.

- **Who takes the focus.** In a `Sheet` or `Dialog` the first field is marked `data-initial-focus` (or passed as `initialFocus`): `useModal` focuses the panel after the children's effects, so a field that focuses itself on mount loses it, and only the dev server hides that (effects run twice). Anything that focuses by itself when it becomes ready checks `isTypingTarget(document.activeElement)` first (`shell/chat-view.tsx`).
- **State pushed and read.** Where a subscription writes a query with `setQueryData`, call `cancelQueries` for it first: a read still in flight would put the older state back for good. A provisional value shown during a save is dropped with `notifyManager.schedule` after `await invalidateQueries()`: the promise resolves before the components hear of the new data, and the old value would flash back.
- `useIsOn` answers true for every module until the list arrives: never freeze it in a `useState` initial value.
