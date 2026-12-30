# Server (`@hub/server`)

Fastify 5 with tRPC 11 mounted at `/trpc`. `src/server.ts` builds the app (`buildServer()`), `src/index.ts` listens, `src/router.ts` holds `appRouter` and exports `type AppRouter` (the package entry point, consumed by the web app for types).

Notes about one module live in `AGENTS.md` inside that module's folder (`src/modules/<name>/` and the folders named below). Read the one for every module you touch.

`src/modules/audio/`, `src/modules/media/`, `src/modules/pomodoro/`, `src/modules/theme/`, `src/modules/layout/`, `src/modules/system/`, `src/modules/notes/`, `src/modules/ia/` (`mail`, `sites`, `weather`, `study`, and `music` live in `hub-shared`; `Oggi` stays in the web shell).

## Where files go

```
src/
  index.ts, server.ts (buildServer), router.ts (appRouter), smoke.ts, and their tests (server-*.test.ts)
  core/      trpc, auth, origin, exec, live, config: what every module relies on
  db/        Drizzle schema and connection
  modules/<name>/  one folder per module: router, live hub, parsers, fixtures/ (devices holds pairing too)
  testing/   fake.ts (the e2e fake server), supervisor.ts (runs it, a clean one per test) and fake-desktop.ts: test-only, never imported by index.ts
```

- Same flat rules as the web app: no barrels, no folder per file, a helper lives in the one module that uses it until a second one does.

## Node type stripping

The server runs `.ts` files directly with Node 24, so only erasable TypeScript is allowed:

- relative imports carry the `.ts` extension (`./router.ts`);
- type-only imports use `import type` or inline `type` (`verbatimModuleSyntax`);
- no `enum`, `namespace`, parameter properties or decorators (`erasableSyntaxOnly`); use `as const` objects and zod enums instead.

## Patterns

- Procedures take zod schemas as input (`.input(z.object(...))`); never trust a client value without one.
- Procedures live in module sub-routers (see "Action registry"), never as a flat list in `appRouter`.
- Plain functions and factories over classes. Return values, throw `TRPCError` for client-facing failures.
- External commands (`wpctl`, `playerctl`, `hyprctl`, `caelestia`) go through `ctx.run`, never `execFile` directly in a module. Their output is parsed defensively: missing devices and absent players are normal states, not crashes.
- Log with `app.log` / `req.log`, not `console.log`.
- Work that must run one at a time goes through `new PQueue({ concurrency: 1 })` (`p-queue`; `backup.ts`, `catalog.ts`, `settings-router.ts`), never a hand-chained promise. Counting cloud starts stays in `core/cloud-limiter.ts`: the library cannot restart from saved times, change its cap while running or keep places for the assistant. Modules import it as `PQueue` from `core/module.ts`.
- **A 200 means it worked** (owner, 2026-12-30). What failed throws a `TRPCError` with its real code; never `ok: false`, `error` or `status: 'failed'` inside a successful answer. Fields a form must mark travel in the error (`invalidFields` in `core/errors.ts`, 422). `hiddenFailure`, run on every procedure in `core/trpc.ts`, turns `ok: false` into a 500; a mutation answering `error` or a failed state is refused under `NODE_ENV=test` and only logged on the real Hub, where the write may have worked. A query may report a state that is not its own failure (the last copy, a voice error). A list or partial read that lost one source says so in its own field: that is data.

## Action registry

- `core/focus-history.ts` exposes totals and completion notifications without giving modules the core database.
- `core/desktop-notify.ts` builds the required `deps.desktopNotify` for every role: `notify-send` plus optional `pw-play` chime through `run` on standalone and secondary (failures logged at `warn`), and `nodeHub.notifyDesktop` on primary (`false` when offline).
- deliberately not `z.literal`, because the command palette builds its form from the JSON Schema and cannot run a `const` field

The registry is the tRPC router: a module is a `defineModule` definition in `src/modules/<module>/module.ts` (see `docs/modules.md`), listed in `src/modules.ts`; `createAppRouter` mounts its sub-router (`router.ts` next to it) under its name. `health` is a root procedure, `devices` and `pairing` are two definitions from one folder. It exposes `state` (query), `onState` (subscription, see "Live state") and one mutation per action.

- Every mutation sets `.meta({ label, description, danger? })` (`ActionMeta` in `src/core/trpc.ts`): `label` is short Italian UI copy; `description` is English for an LLM ("Switch the default audio output to the next configured device"). `src/router.test.ts` requires both. Protected `registry.list` enumerates mutations and queries explicitly opted in with `label` and `description`, with `kind` and input JSON Schema generated with zod `io: "input"`; the palette filters for mutations. Opaque parsers remain listed but cannot run through generated forms.
- A zod field with `.meta({ 'x-palette': false })` stays in the JSON Schema (MCP, assistant) but the palette form does not draw it (`apps/web/src/shell/palette-input.ts`, optional fields only).
- `pageOnly: true` in the meta keeps an action out of `registry.list` (so the palette) and out of MCP `tools/list` and `tools/call`: only its own page calls it (for example catalog `mail` sending and archiving: an MCP call runs as loopback, so `loopbackProcedure` alone would allow confirmation dialogs from agents).
- `core/registry.ts` removes zod JSON Schema's open index signature from its public type: tRPC serialization otherwise erases named fields into unknown, breaking inferred web forms. Runtime JSON Schema stays intact.
- The context is the core only: `{ db, run, config, files, client, remoteAddress, sockets }` (the last three are "Trust, pairing and the LAN"). Live hubs, the media art cache and pairing codes are built inside each module's `create` and reach its router by closure, never through `ctx`. `run` (`src/core/exec.ts`) is `execFile` with an argument array, 3 s default timeout and a 16 MB buffer (`pw-dump` alone is ~350 KB and grows with streams). It resolves `{ stdout, stderr, code }` and never throws: a non-zero exit, a missing binary and a timeout all come back as a code.
- `buildServer({ dbPath, deps?: { run, fetch }, config?, isLoopback?, webRoot?, moduleRoots?, exampleModules?, onlyModules? })` defaults to the real `run` and `fetch`, an empty config, the real loopback check, no static files and no discovered modules (`index.ts` passes the private root). `onlyModules` (folder names) limits discovery to those folders of every root, examples included; unset loads all and `index.ts` never sets it. A private module's tests pass its own name so a broken sibling cannot fail them (`server-modules.test.ts` pins it). Tests inject a fake `run` and a literal config, so they never touch the desktop or `config.local.json`; artwork tests inject `fetch` too.
- Parsing is pure and lives next to the router (`modules/audio/pipewire.ts`, `modules/media/playerctl.ts`): no I/O, zod at the boundary, unknown shapes skipped. Fixtures use generic device names only (`modules/audio/fixtures/pw-dump.json`).
- Action labels in registry metadata are short Italian copy. Desktop notifications keep their Italian text in one `copy.ts` per module (`modules/pomodoro/copy.ts`), never inline in the logic; private modules follow the same rule. Other server copy stays English. The only user-facing strings it returns to clients are values from the user's config (output labels); error messages are short English text that the web app replaces with its own copy.

## Live state

In `docs/agents/server-live-state.md`: read it before touching live hubs, `onState` subscriptions or the push of module state.

## Config

`loadConfig()` in `src/core/config.ts` reads `$HUB_CONFIG`, otherwise an existing `${XDG_CONFIG_HOME:-$HOME/.config}/hub/config.json`, otherwise `config.local.json` at the repo root (resolved from `import.meta.url`, not the cwd). A missing file is an empty config; an invalid one throws a message naming the file and the field. Personal values (output labels, device name matches) live there, validated by the zod schema; `server.allowedOrigins` (array, default empty) adds page origins to the WebSocket allowlist; `config.example.json` is tracked with fake values and a test checks it parses. `src/index.ts` loads it and passes it to `buildServer`; procedures read `ctx.config`.

`HUB_PORT` moves both the server and the Vite proxy target, so a second dev stack can run next to one that is already on 4180. `server.host` (default `127.0.0.1`) is where `src/index.ts` listens; `assertCanListen(config)` refuses to start on a host the LAN can reach while `server.allowedOrigins` is empty, because every page would be refused, and its message says which origin to add (for example `http://<pc-name>.local:4180`).

- `core/public-host.ts` holds shared public-host and IP checks; import it directly in server code, because `core/module.ts` also reaches the browser. For the same reason nothing `module.ts` imports may touch `node:*`: `core/tool-name.ts` is apart from `core/module-tools.ts` (one import of the latter left Lavoro's page blank). `pinnedRequest` keeps GET/body defaults; `method` and `statusOnly` let status monitors use HEAD or GET without downloading bodies.

## Settings (Impostazioni)

In `docs/agents/server-settings.md`: read it before touching the settings router, config editing or module enable/disable.

## Fake desktop and smoke check

In `docs/agents/server-fake-desktop.md`: read it before touching the fake desktop, `pnpm smoke` or a wrapped system tool.

## Trust, pairing and the LAN

In `docs/agents/server-trust.md`: read it before touching auth, pairing, device tokens, procedure kinds or LAN binding. Always-on servers set `server.trustLoopback: false` and mint pairing codes over ssh via `pnpm pairing:code` using the per-boot 0600 `host.token` (`core/host-token.ts`).

## Database: Drizzle v1 + SQLite (`node:sqlite`)

In `docs/agents/server-database.md`: read it before touching schemas, migrations or module databases.

## HTML for modules

- `@hub/server` itself has no `linkedom` dependency (`linkedom` was extracted to per-module `package.json` + `pnpm-lock.yaml` in step 103; see `docs/modules.md`). Modules needing DOM parsing install `linkedom` in their own folder and import `{ parseHTML } from 'linkedom'` directly.
- The server tsconfig has no DOM lib, while modules are typechecked with the DOM lib (`scripts/tsconfig.modules.json`), where `parseHTML(...).document` is a plain `Document`. Do not import linkedom's `DOMParser`: it returns linkedom's own `HTMLDocument`, which is not assignable to `Document`.
- linkedom's parser is lenient and not spec-exact on malformed markup. Code that must be safe on hostile input builds its output from an allowlist and escaped text instead of editing the parsed tree, and its tests assert properties (only allowlisted tags, no attribute) over a list of hostile strings rather than exact trees.

## Security invariants

- `core/trpc.ts` explicitly sets `isDev: false` and an `errorFormatter` that replaces unexpected `INTERNAL_SERVER_ERROR` causes (`error.cause !== undefined`) with `'Internal server error'`, never exposing stacks or source paths regardless of `NODE_ENV` or the service environment.
- Typed error reasons live in `core/errors.ts` (`peerOffline`, `invalidGitUrl`, `errorReason`, `isPeerOffline`, `receivedError`), attached on the `TRPCError` instance and sent as `error.data.reason` by `errorFormatter`; only `receivedError` maps wire code and message back to a reason.
- Global `onRequest` `Host` validation (`isAllowedHost` in `core/origin.ts`) rejects missing, multi-valued, malformed, obfuscated or foreign `Host` headers with `421` across HTTP routes and WebSocket upgrades.
- `@fastify/helmet` sets global security headers (`X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, CSP without `'unsafe-eval'`, `'unsafe-inline'` scripts, `upgrade-insecure-requests`, or `hsts` so plain-HTTP LAN `/deck` keeps working).
- HTTP `/trpc` runs in its own scoped plugin (`server.ts`) rejecting present non-allowlisted `Origin` headers with `403`, non-`application/json` non-GET/HEAD/OPTIONS requests with `415`, and removing `multipart/form-data` from that scope (`registerFiles` keeps its own scope). `@fastify/websocket` caps `maxPayload` at 1 MiB.
- `isAllowedOrigin` (`core/origin.ts`) rejects origins longer than 256 chars and strips trailing slashes linearly; `DEV_ORIGINS` includes `http://localhost:4180`.
- `serializeRequest` (`server.ts`) strips query strings from request logs and WebSocket refusal logs omit query strings and raw untrusted `Origin` values.
- `core/files.ts` enforces 50 entries and 100 MiB total quota (`413` on `/files`), and `GET /files/:id` answers generic `500` on read/open failures without OS paths. `discoverModules` reserves `'jobs'`; `calendar.range` caps spans at 400 days (`series.ts` caps expansion at 401 days); `assistant.warm`/`ask` use `loopbackProcedure` (`FORBIDDEN` for paired devices, preserving tokens in `authLink`).
- `@fastify/compress` is registered in two scopes only, `/trpc` and the built app (`COMPRESS` in `server.ts`), never on the root: `/files`, `/node`, `/mcp` and module routes keep their own bytes. `globalDecompression: false` stays, or a small request body could unpack to fill the memory. In the tRPC scope it is awaited before the plugin, because it only reaches routes added after it. `server-compress.test.ts` pins all three.
- WebSocket upgrades (tRPC subscriptions, the deck) check `Origin` against an allowlist before the connection is bound: CORS does not cover WebSockets, so any page open in the browser could otherwise drive the desktop through `localhost`. It lives in `src/server.ts`: `verifyClient` (the 2-argument form, the only one that can answer 403) in the `@fastify/websocket` options, with `isAllowedOrigin` from `src/core/origin.ts`. A missing `Origin` is refused too; a refused upgrade is logged at `warn`. The allowlist is `DEV_ORIGINS` (Vite on 5173, the server on 4180) plus `config.server.allowedOrigins`; trailing slash and case are ignored. Vite on another port (it moves to 5174 when 5173 is taken) is refused until its origin is in the config. HTTP CORS is not configured yet; when it is, it reads the same allowlist.
- `/files` (`core/file-routes.ts`) refuses a request whose `Origin` is present and off the same allowlist: a multipart POST is a CORS simple request with no preflight, so without it any page open on the PC could upload from loopback. tRPC is covered by its `application/json` requirement (415 otherwise). `server-files.test.ts` pins both.
- Fastify `routerOptions.maxParamLength` is 5000 (`server.ts`): tRPC puts a whole HTTP batch in one path parameter, and the default 100 answered 414 once a page batched about 8 calls (Lavoro's initial state broke; `server-batch.test.ts`).
- `@fastify/websocket` must be registered before the tRPC plugin (which gets `useWSS: true` and `keepAlive`), or the WebSocket route is not recognised.
- Who may call what is decided in the tRPC context and three procedure kinds, never inside a procedure body: see "Trust, pairing and the LAN".
- Destructive actions (`danger: true` in the meta) are refused with `PRECONDITION_FAILED` unless the input carries `confirmed: true`: `confirmDanger` in `core/trpc.ts` is middleware on the base procedure, so it covers every kind and runs before input validation. Each danger mutation also declares `confirmed: z.literal(true)` so the typed client must pass it; web controls use `HoldButton` or `HoldTile`. `src/router.test.ts` lists every danger mutation and checks each is refused without the flag and runs with it.

## LLM gate, ia module and Brief

In `docs/agents/server-llm.md`: read it before touching `core/llm-gate.ts`, the `ia` module, the cloud limiter, the local engine guard, the Brief or assistant conversation history.

## Tests

In `docs/agents/server-tests.md`: read it before writing or changing server tests.

## Server watch

- `core/server-watch.ts` (primary with `autoBackup` only) writes battery, heat, disk and copy problems to the Inbox as writer `system`. An episode is open while its item has no outcome (`inbox.openKeys`), keys carry the start time, clearing sets "Rientrato"; the 30-day Inbox prune lets a lasting problem speak again. A failed reading (`undefined`) never opens or closes an episode.

## Backup

In `docs/agents/server-backup.md`: read it before touching backup.

## Jobs

In `docs/agents/server-jobs.md`: read it before touching jobs.

## MCP agents

In `docs/agents/server-mcp-agents.md`: read it before touching MCP, agents, agent calls or the assistant.

## Node link

In `docs/agents/server-node-link.md`: read it before touching `/node/ws`, node pairing, `peers`, `node-hub`, `node-link` or `node-token-file`.
