# Web (`@hub/web`)

React 19 SPA built with Vite. In dev, `/trpc` is proxied to the server (`vite.config.ts`). Two layouts: `/desk` (4K dashboard) and `/deck` (iPhone X PWA, 375x812, no scroll, dark).

Browser floor: Safari 16.4. The Deck iPhone X stops at iOS 16 (16.7), which is also Tailwind v4's floor. This project's Baseline target is Baseline 2022. One bundle serves every page, so a newer feature (popover, View Transitions, anchor positioning, `field-sizing`, `light-dark()`, `@starting-style`) ships only with a fallback that still works on the Deck.

- `vite.config.ts`: HTML hooks injecting inline module imports run with `order: 'pre'`, so Vite rewrites bare imports before the browser sees them. The example settings post-it regression rejects unresolved imports via its console/page-error assertions.

Notes about one module live in `AGENTS.md` inside that module's folder (`src/modules/<name>/` and the folders named below). Read the one for every module you touch.

`src/modules/devices/`, `src/components/ui/`, `src/modules/media/`, `src/modules/pomodoro/`, `src/shell/`, `src/modules/audio/`, `src/theme/`, `src/settings/`, `src/modules/system/`, `src/modules/jobs/`, `src/modules/notes/`, `src/modules/calendar/`.

## Desk layers and scrolling

In `docs/agents/web-desk-layers.md`: read it before touching desk layering, overlays or scroll containers.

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

- A file used by one module lives in that module. It moves to `components/` (UI) or `lib/` (logic) only when a second module uses it. `shell/` never holds module content.
- Flat: at most two folder levels under `src/` (`modules/pomodoro/desk-panel.tsx`); `components/ui/` is the only deeper folder. No folder per component.
- A small piece used by one component stays in that component's file; it gets its own file in the module when a second file needs it or the file passes about 250 lines. No abstraction for later.
- No `index.ts` barrels: import from the defining file. One main export per file, file named after its role in kebab case (`desk-panel.tsx`, `deck-tile.tsx`); hooks are `use-*.ts`. Exported names stay descriptive (`PomodoroPanel`).

## Routing: TanStack Router (file-based)

- Routes are files in `src/routes/` (`__root.tsx`, `index.tsx` redirects to `/desk`, `desk.tsx` (layout), `desk.index.tsx` (Panoramica), `desk.{media,system,devices,settings,lavoro,messaggi}.tsx` (zone pages) and `desk.$module.tsx` (module zones), `deck.tsx`). The Vite plugin regenerates `src/routeTree.gen.ts` in dev and build, `tsr generate` does it before typecheck. It is committed but never edited by hand, and excluded from lint and Prettier.
- Every zone route sets `validateSearch: zoneSearch` (`lib/zone-search.ts`): a zod schema, `z.object({ tab: z.string().optional().catch(undefined) })`, that the router runs as a Standard Schema (`router-core` `validateSearch()` calls `~standard.validate` and fails the whole route on an issue, so a value that is not a string is dropped with `.catch`, never rejected; `?tab=3` arrives as a number). Pages with filters extend it. `/desk/$module` sets `zoneSearch.loose()`: `validateSearch` gets only the query, never the `$module` param, so the generic route cannot pick a module schema and must keep unknown keys; each module validates its own with `zoneSearch.extend` and `.catch` on every field. `zod` is a dependency of the web app at the server's version (one copy in the lockfile); use it for URL state, not for tRPC (those types come from the server).
- Web schemas import `z` from `src/lib/zod-csp.ts`, which configures `z.config({ jitless: true })` before any schema builds so Zod v4 skips its `new Function("")` probe under `@fastify/helmet`'s strict `script-src 'self'` CSP.
- In `vite.config.ts` the router plugin must stay before `react()`, or generation and code splitting fail silently.
- Each layout route calls `useLayout('desk' | 'deck')`, which sets `html[data-layout]`; layout-wide CSS (the desk root size) keys off that attribute.

## Data: tRPC + TanStack Query

- `src/lib/trpc.ts` exports `TRPCProvider` and `useTRPC` from `@trpc/tanstack-react-query`.
- Use the options proxy with plain TanStack Query hooks: `useQuery(trpc.health.queryOptions())`, `useMutation(trpc.x.mutationOptions())`. Invalidate with `queryClient.invalidateQueries({ queryKey: trpc.x.queryKey() })`.
- Do not wrap these in custom hooks unless the wrapper adds real logic (combining queries, a shared derived shape). Forwarding options is not logic.
- Types come from the server router. Never redeclare a server type by hand; infer it (`inferRouterOutputs<AppRouter>`) if you need it outside a hook.
- Live state comes from the server's subscriptions: `useSubscription(trpc.x.onState.subscriptionOptions())` (from `@trpc/tanstack-react-query`). `data` is `undefined` until the first push and survives reconnects (only `idle` clears it), which is what lets tiles show the last known state. No `refetchInterval`, and stateful module controls do not invalidate queries: the server pushes the new state. The generic palette dispatcher invalidates cached queries after a successful action because layout and device administration also have query-only state. The `state` queries stay on the server for tests and LLM tools; the web app does not call them.
- Links (`src/main.tsx`): `splitLink` sends subscriptions over `wsLink({ client: wsClient })` and everything else over `httpBatchLink`. `wsClient` lives in `src/lib/trpc.ts`, its URL is built from `location` (so the Vite proxy in dev and the LAN later both work), and the browser sends the page origin with the upgrade: the server refuses any origin not on its allowlist. In dev the page must be on `http://localhost:5173` or `http://127.0.0.1:5173`, or its origin must be in the server config (`server.allowedOrigins`), for example when Vite moves to another port.
- **Auth**: `src/lib/auth.ts` keeps the device token in `localStorage` (`hub.token`, `useToken()` with `useSyncExternalStore`). HTTP sends it as `Authorization: Bearer` (`headers` on `httpBatchLink`), the socket as `connectionParams` (a function, read on every connect). The server decides who a socket is once, when it connects, so `replaceToken(token | null)` in `src/lib/trpc.ts` closes `wsClient` first and the next subscription opens a new one with the new token; use it, never `setToken` alone. `authLink` (constructed in `src/lib/trpc.ts` via pure `createAuthLink` in `src/lib/auth-link.ts`, first link) turns any `UNAUTHORIZED` answer, from a query, a mutation or a subscription, into `replaceToken(null)`: a revoked or unknown token lands on the pairing screen. A wrong pairing code is `BAD_REQUEST`, on purpose, so it never looks like a lost token.
- `useConnectionLost()` (`src/lib/trpc.ts`, `useSyncExternalStore` over `wsClient.connectionState`) is true when the state is `connecting` with an error, that is the socket closed or failed and the client is retrying; the first attempt has no error and is not "lost". The deck header swaps its status for `connection_lost` and tiles get `stale`. The page recovers by itself when the server comes back, no reload.
- `null` is a real answer (`media.state` with no player); `undefined` data means not loaded yet. Check `=== undefined`, not falsiness.

## Styling: Tailwind v4 + design tokens

- **One rule for the two faces (owner, 2026-11-17):** JetBrains Mono only for figures that change: `text-readout` (a large figure: clock, timer, percentages, counts) and `text-figure` (a small one: a unit, the day line's hours, the status line, Studio's step numbers). Every label, title and state, machine ones included, is Urbanist: `text-caps` (small capitals) or the type roles. Code the owner reads or copies (a command, a JSON setting) is `text-code`. `lint:tokens` fails on a hand-written `font-mono` outside `components/ui/`. The boards of step 68 drew labels in mono; the owner found the mix incoherent once built ("robe slegate"), so the rule replaced them. `Ticks` represents discrete counts, not continuous progress.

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
- `src/paraglide/` is generated (Vite plugin in dev, `pnpm --filter @hub/web i18n` before typecheck) and gitignored: never edit it.

## No magic values

- Sizes, spacing, radii, colors, durations and font sizes come from theme tokens or the Tailwind scale, never inline literals. If a value is missing, add a token in `src/index.css` and reuse it; a per-file `const SIZE = 24` is a second source of truth that drifts.
- Before building a component, check `src/components/` (and Hairline UI) for one to reuse or extend.

## Conventions

- Never put a path or any unbreakable string in a `flex` row without `min-w-0`: it pushed the `ml-auto` button over the next column (step 43b).
- `TextMorph` duplicates button text, so e2e reads `aria-label`, not `toHaveText`.
- Do not flip a button's `type` between `button` and `submit` on click (React flips it before the default action, the click then submits): render two elements.
- a hook returned as an object must use arrow properties (`setView: (v) => ...`) or the type-aware lint flags the destructured method as unbound.

- `lib/use-now.ts` (`useNow(target | 'clock' | null, offset?)`) is the one clock: a `useSyncExternalStore` whose snapshot is the second on screen, with a timeout per caller on the next whole second of the time left (or of the clock); `null` schedules nothing. Never tick with `setInterval` or read `Date.now()` in render.

- Function components and named exports.
- Relative imports keep the `.tsx`/`.ts` extension, like the server.
- Touch targets on the deck at least 44px; icon-only buttons carry an accessible label (`aria-label`). Every action button shows pending, done and error states.
- Destructive actions use `components/hold-button.tsx` (`HoldButton`), never a single tap: a wrapper over Hairline `hold-to-confirm` with 800 ms, Italian labels and hint (the vendored component got a `hint` prop for it), an accessible name that says it needs a hold. Its `onConfirm` passes `confirmed: true`, which the server requires for every `danger` mutation (`devices.revoke`, `theme.delete`, `system.suspend/reboot/powerOff`). `outline` gives the quiet pill for a row of several (the power actions); the vendored component got `variant` for it and `min-h-touch` in place of an `h-11` that the token scale does not compile. On the deck the same hold is `components/hold-tile.tsx` (`HoldTile`): tile shape, ring around the icon, built on the vendored `useHoldConfirm`.
- **React Compiler is on** (`vite.config.ts`: `@rolldown/plugin-babel` with `reactCompilerPreset`, Babel 7). No hand-written `useMemo`, `useCallback` or `memo`; if one is truly needed, a comment says why. Vendored Hairline files keep theirs as shipped. `HUB_COMPILER_LOG=1 pnpm --filter @hub/web build` lists components the compiler skips, with the reason (a disabled React lint rule, a `try` with `finally` or without `catch`, a computed object key, a ternary inside a logical test); run it instead of trusting a list here (on 2026-11-16 it named 19 public files, ten of them in `components/ui/`, plus private ones). A skipped component runs uncompiled and correctly. Babel must stay on 7: with Babel 8 the compiler 1.0 skips every component that has a default value in its props. Never read the DOM or other outside state during render (computed styles, sizes, `Date.now()`): the compiler memoizes it and it goes stale. Read it with `useSyncExternalStore` (the widget board's grid metrics are the example).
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
