# Modules that are off

From `apps/web/AGENTS.md`; read it before touching module availability or disabled-module UI.

- The served UI can update before the backend restarts. New catalog response fields need defaults in `settings/catalog-source.tsx`; `catalog.spec.ts` guards the previous API shape.

- Off modules (`lib/enabled-modules.ts`, `useIsOn`/`useLiveModuleUIs` over the protected `modules.enabled`): until it answers everything counts as on. `useZones()` (rail, keys 1-9, palette Vai a; a section-only zone goes when its last section's module is off), `pageTabs` through `useLiveModuleUIs`, `useWidgets()` (the saved layout keeps off widgets, so switching on brings them back) and `useDeckPages()` (`shell/deck-page-config.ts` maps every tile to its module) all filter by it. `modules.enabled` goes over its own `httpLink` (`main.tsx`): in the batch with `health` it broke every spec that pins `health`.

- `ModuleAvailabilityProvider` in `main.tsx` combines `modules.enabled` with each `ModuleUI.useAvailable` hook, using stable per-module layers. `usePending`/`pendingPage` keep zone skeleton geometry. Domain hooks import raw enabled state from `lib/module-enabled.ts`, never `enabled-modules.ts`: the latter imports the UI registry and would create a cycle and leak Vite-only types into module checks.

- A module that runs on the PC while the PC is off is not "off": `lib/node-state.ts` (`NodeStateProvider` in `main.tsx`, `useModuleOffline(name)`) reads `nodes.onState` `remoteModules`. Offline, the module's subscriptions are disabled (`enabled: !offline`), deck tiles of `audio` and `system` leave the deck (owner, 2026-12-22: nothing that cannot be pressed; `isShown` in `shell/deck-page-config.ts`), while Sistema stays for theme and tile order, desk widgets and pages show `components/pc-off-note.tsx` (`PcOffNote`, compact in widgets; offers Accendi PC through `modules/wake/use-wake.ts` when a wake target exists). The provider invalidates `registry.list` when reachability changes, so the palette follows live.
