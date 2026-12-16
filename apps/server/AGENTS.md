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
  testing/   fake.ts (the e2e fake server) and fake-desktop.ts: test-only, never imported by index.ts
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

## Action registry

- `core/focus-history.ts` exposes totals and completion notifications without giving modules the core database.
- deliberately not `z.literal`, because the command palette builds its form from the JSON Schema and cannot run a `const` field

The registry is the tRPC router: a module is a `defineModule` definition in `src/modules/<module>/module.ts` (see `docs/modules.md`), listed in `src/modules.ts`; `createAppRouter` mounts its sub-router (`router.ts` next to it) under its name. `health` is a root procedure, `devices` and `pairing` are two definitions from one folder. It exposes `state` (query), `onState` (subscription, see "Live state") and one mutation per action.

- Every mutation sets `.meta({ label, description, danger? })` (`ActionMeta` in `src/core/trpc.ts`): `label` is short Italian UI copy; `description` is English for an LLM ("Switch the default audio output to the next configured device"). `src/router.test.ts` requires both. Protected `registry.list` enumerates mutations and queries explicitly opted in with `label` and `description`, with `kind` and input JSON Schema generated with zod `io: "input"`; the palette filters for mutations. Opaque parsers remain listed but cannot run through generated forms.
- `pageOnly: true` in the meta keeps an action out of `registry.list` (so the palette) and out of MCP `tools/list` and `tools/call`: only its own page calls it (for example catalog `mail` sending and archiving: an MCP call runs as loopback, so `loopbackProcedure` alone would allow confirmation dialogs from agents).
- `core/registry.ts` removes zod JSON Schema's open index signature from its public type: tRPC serialization otherwise erases named fields into unknown, breaking inferred web forms. Runtime JSON Schema stays intact.
- The context is the core only: `{ db, run, config, files, client, remoteAddress, sockets }` (the last three are "Trust, pairing and the LAN"). Live hubs, the media art cache and pairing codes are built inside each module's `create` and reach its router by closure, never through `ctx`. `run` (`src/core/exec.ts`) is `execFile` with an argument array, 3 s default timeout and a 16 MB buffer (`pw-dump` alone is ~350 KB and grows with streams). It resolves `{ stdout, stderr, code }` and never throws: a non-zero exit, a missing binary and a timeout all come back as a code.
- `buildServer({ dbPath, deps?: { run, fetch }, config?, isLoopback?, webRoot?, moduleRoots?, exampleModules?, onlyModules? })` defaults to the real `run` and `fetch`, an empty config, the real loopback check, no static files and no discovered modules (`index.ts` passes the private root). `onlyModules` (folder names) limits discovery to those folders of every root, examples included; unset loads all and `index.ts` never sets it. A private module's tests pass its own name so a broken sibling cannot fail them (`server-modules.test.ts` pins it). Tests inject a fake `run` and a literal config, so they never touch the desktop or `config.local.json`; artwork tests inject `fetch` too.
- Parsing is pure and lives next to the router (`modules/audio/pipewire.ts`, `modules/media/playerctl.ts`): no I/O, zod at the boundary, unknown shapes skipped. Fixtures use generic device names only (`modules/audio/fixtures/pw-dump.json`).
- Action labels in registry metadata are short Italian copy. Desktop notifications keep their Italian text in one `copy.ts` per module (`modules/pomodoro/copy.ts`), never inline in the logic; private modules follow the same rule. Other server copy stays English. The only user-facing strings it returns to clients are values from the user's config (output labels); error messages are short English text that the web app replaces with its own copy.

## Live state

Deck tiles update by push, over the tRPC WebSocket (`wsLink` on the client). Polling stays the source of truth on purpose: media keys, the Caelestia popout and Spotify itself change state without going through Hub.

- `createLiveHub(read, intervalMs = 1000)` in `src/core/live.ts` is one poller shared by all subscribers: it reads only while someone is subscribed, compares the JSON with the last value and emits only on change. Pass `null` as the interval for push-only modules such as Pomodoro; it reads only on subscribe and notify. Reads never overlap (a tick or `notify()` that arrives mid-read triggers one more read afterwards, so a state read before a mutation finished is never the last word). A throwing `read` ends the subscriptions with that error instead of crashing the poller, but `read` should not throw on expected conditions (`run` never does).
- A hub's generation advances when the last subscriber leaves: in-flight success and error from that generation must be discarded even if a new subscriber has arrived. Queue a fresh read for the new generation; clearing `latest` alone is insufficient. Regression in `live.test.ts`.
- Each stateful module has `src/modules/<module>/live.ts` with `read<Module>State(run, ...)` (the one function behind both the `state` query and the hub) and `create<Module>Live(...)`. Each module's `create` builds its hubs once per server (`buildServer` calls every factory); they are not module-level singletons, so tests with a fake `run` never share state.
- `onState: protectedProcedure.subscription(({ signal }) => live.subscribe(signal))`, with `live` the hub the module's factory built. Always pass `signal`: the generator parks on `events.on(...)` and `return()` on an async generator that is mid-`await` is queued until the next event, so only the abort signal ends an idle subscription (and stops the timer when the last one leaves). The first yield is the current state, then every change; a new subscriber after an idle period reads fresh state instead of replaying a stale one.
- After a mutation succeeds: `void live.notify()`. It is a no-op without subscribers, so HTTP-level tests that assert the last `run` call (`calls.at(-1)`) are unaffected. The new state is pushed, the mutation does not return it.
- Measured on the real stack: a change made in Spotify reached the tile in 0.6 to 0.7 s (it waits for the next 1 s tick). playerctl lags the real change slightly after a mutation, so the immediate refresh can still read the old status; the next tick corrects it.
- Event sources (`pw-mon`, `playerctl --follow`) are a possible later optimisation, not a requirement.

## Config

`loadConfig()` in `src/core/config.ts` reads `$HUB_CONFIG`, otherwise an existing `${XDG_CONFIG_HOME:-$HOME/.config}/hub/config.json`, otherwise `config.local.json` at the repo root (resolved from `import.meta.url`, not the cwd). A missing file is an empty config; an invalid one throws a message naming the file and the field. Personal values (output labels, device name matches) live there, validated by the zod schema; `server.allowedOrigins` (array, default empty) adds page origins to the WebSocket allowlist; `config.example.json` is tracked with fake values and a test checks it parses. `src/index.ts` loads it and passes it to `buildServer`; procedures read `ctx.config`.

`HUB_PORT` moves both the server and the Vite proxy target, so a second dev stack can run next to one that is already on 4180. `server.host` (default `127.0.0.1`) is where `src/index.ts` listens; `assertCanListen(config)` refuses to start on a host the LAN can reach while `server.allowedOrigins` is empty, because every page would be refused, and its message says which origin to add (for example `http://<pc-name>.local:4180`).

- `core/public-host.ts` holds shared public-host and IP checks; import it directly in server code, because `core/module.ts` also reaches the browser. `pinnedRequest` keeps GET/body defaults; `method` and `statusOnly` let status monitors use HEAD or GET without downloading bodies.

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
- Global `onRequest` `Host` validation (`isAllowedHost` in `core/origin.ts`) rejects missing, multi-valued, malformed, obfuscated or foreign `Host` headers with `421` across HTTP routes and WebSocket upgrades.
- `@fastify/helmet` sets global security headers (`X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, CSP without `'unsafe-eval'`, `'unsafe-inline'` scripts, `upgrade-insecure-requests`, or `hsts` so plain-HTTP LAN `/deck` keeps working).
- HTTP `/trpc` runs in its own scoped plugin (`server.ts`) rejecting present non-allowlisted `Origin` headers with `403`, non-`application/json` non-GET/HEAD/OPTIONS requests with `415`, and removing `multipart/form-data` from that scope (`registerFiles` keeps its own scope). `@fastify/websocket` caps `maxPayload` at 1 MiB.
- `isAllowedOrigin` (`core/origin.ts`) rejects origins longer than 256 chars and strips trailing slashes linearly; `DEV_ORIGINS` includes `http://localhost:4180`.
- `serializeRequest` (`server.ts`) strips query strings from request logs and WebSocket refusal logs omit query strings and raw untrusted `Origin` values.
- `core/files.ts` enforces 50 entries and 100 MiB total quota (`413` on `/files`), and `GET /files/:id` answers generic `500` on read/open failures without OS paths. `discoverModules` reserves `'jobs'`; `calendar.range` caps spans at 400 days (`series.ts` caps expansion at 401 days); `assistant.warm`/`ask` use `loopbackProcedure` (`FORBIDDEN` for paired devices, preserving tokens in `authLink`).
- WebSocket upgrades (tRPC subscriptions, the deck) check `Origin` against an allowlist before the connection is bound: CORS does not cover WebSockets, so any page open in the browser could otherwise drive the desktop through `localhost`. It lives in `src/server.ts`: `verifyClient` (the 2-argument form, the only one that can answer 403) in the `@fastify/websocket` options, with `isAllowedOrigin` from `src/core/origin.ts`. A missing `Origin` is refused too; a refused upgrade is logged at `warn`. The allowlist is `DEV_ORIGINS` (Vite on 5173, the server on 4180) plus `config.server.allowedOrigins`; trailing slash and case are ignored. Vite on another port (it moves to 5174 when 5173 is taken) is refused until its origin is in the config. HTTP CORS is not configured yet; when it is, it reads the same allowlist.
- `/files` (`core/file-routes.ts`) refuses a request whose `Origin` is present and off the same allowlist: a multipart POST is a CORS simple request with no preflight, so without it any page open on the PC could upload from loopback. tRPC is covered by its `application/json` requirement (415 otherwise). `server-files.test.ts` pins both.
- Fastify `routerOptions.maxParamLength` is 5000 (`server.ts`): tRPC puts a whole HTTP batch in one path parameter, and the default 100 answered 414 once a page batched about 8 calls (Lavoro's initial state broke; `server-batch.test.ts`).
- `@fastify/websocket` must be registered before the tRPC plugin (which gets `useWSS: true` and `keepAlive`), or the WebSocket route is not recognised.
- Who may call what is decided in the tRPC context and three procedure kinds, never inside a procedure body: see "Trust, pairing and the LAN".
- Every LLM call goes through the budget/rate-limit gate in `core/llm-gate.ts` before hitting the provider, so a stuck button or a loop cannot burn the quota.
- `index.ts` passes the shared `llmGate` into `buildServer`, which attaches its SQLite usage store before module discovery; core assistant, brief and catalog callers share that queue. Fake servers get isolated gates so closing one database cannot invalidate another server's counter.
- Step 227 lane limit (`core/llm-gate.ts`, `core/config-schema.ts`, `core/node-link.ts`, `server.ts`, `router.ts`): `createLlmGate` accepts `concurrency` (default 1) and `setConcurrency`, wired live on save from `assistant.parallel` (1..4); `minIntervalMs` still paces every start (so NVIDIA/Gemini never burst when `concurrency > 1`) and secondary `node-link` delegates `llm-fetch` overlap to `llmGate`.
- Step 227 local engine spill guard (`core/local-engine-memory.ts`, `modules/system/`, `server.ts`, `index.ts`): on `role !== 'primary'`, when `strataUrl` answers ok, `createLocalEngineMemoryGuard` reads injected `readLocalEngineMemory` (real `/proc` fdinfo `drm-memory-gtt` on port 8080 + `/sys/class/drm/card*/device/mem_info_gtt_used` passed in `index.ts`, never read in tests) at most once per 60 s; > 256 MiB logs one warn (`local engine spilled to system RAM`) per episode and exposes `system.localEngine`/`system.onLocalEngine`.
- Step 228 `ia` module (`modules/ia/`, `core/capabilities.ts`, `core/llm-http.ts`, `core/cloud-limiter.ts`, `db/llm-usage.ts`): built-in `ia` (`provides: ['llm']`, `runsOn: 'any'`, `coreDb: true`) is the sole runtime caller of `core/llm-http.ts` (OpenAI-compatible Strata on `127.0.0.1:8080` + cloud; Ollama removed). Core `assistant`, `brief`, and `extraction` call `llm`; `ia` edits `assistant.{model,numCtx,parallel,cloud}` on `/desk/settings/ia` (leaving only `assistant.enabled` on Core) and exposes `ia.status`. `core/cloud-limiter.ts` keeps one rolling 60 s rpm window and 429 pause (60 s to 8 min, one probe) persisted in SQLite (`cloud_limiter`) on the primary; `reserve` protects `front` turns, and secondary nodes report `cloud: false` and warn once if cloud config is present.
- Step 228 caller guard (`core/llm-callers.test.ts`): fails if any production file outside the allowlist imports model transports or names a provider host.
- `core/brief.ts` persists the daily attempt before provider calls, including unavailable attempts; only explicit refresh retries that day. Keep warnings payload-free and advance its cursor only on success.
- `core/brief.ts` (plan 198) prepares tomorrow's Brief from noon whenever the model is reachable and the items' SHA-256 fingerprint changed (data-change debounce 10 min via `core/data-changes.ts`, `onCapability('local-llm')`, noon timer), and the primary delivers it itself at the weekday hour of core `brief` (catch-up 60 s after a late start): matching fingerprint sends the stored text, otherwise model or plain list. The Desk widget's `ensureToday` is no longer the only trigger.
- `llmGate(cap, call, { minIntervalMs, counted })`: `counted: false` (the catalog `lavoro` mail check) queues and times out like any call but neither meets the cap nor adds to the daily count the Parere shares, so reading a week of mail cannot starve it. `core/capabilities.ts` defines the typed `MailCapability` (`listThreadEntries`, `readMessageText`, `threadOf`, `accounts`) provided by the catalog `mail` module via `capabilities`.
- Only the desk and deck chat move the active assistant conversation (`core/assistant-history.ts`): a turn asked with the host token (`ctx.viaHostToken`) or an agent token is stored under an `ext:` conversation key, and boot restore and `resume` skip `ext:` and legacy `probe-` ids.
- Destructive actions (`danger: true` in the meta) are refused with `PRECONDITION_FAILED` unless the input carries `confirmed: true`: `confirmDanger` in `core/trpc.ts` is middleware on the base procedure, so it covers every kind and runs before input validation. Each danger mutation also declares `confirmed: z.literal(true)` so the typed client must pass it; web controls use `HoldButton` or `HoldTile`. `src/router.test.ts` lists every danger mutation and checks each is refused without the flag and runs with it.

## Tests

In `docs/agents/server-tests.md`: read it before writing or changing server tests.

## Backup

In `docs/agents/server-backup.md`: read it before touching backup.

## Jobs

In `docs/agents/server-jobs.md`: read it before touching jobs.

## MCP agents

In `docs/agents/server-mcp-agents.md`: read it before touching MCP, agents, agent calls or the assistant.

- `/mcp` (`core/mcp.ts`) exposes tool names with `.` replaced by `_` so clients enforcing `^[a-zA-Z0-9_-]{1,64}$` under prefixes (e.g. `mcp_hub_`) accept them; `tools/call` resolves both `_` and legacy `.` names back to canonical `action.path` for confirmation dialogs and `agent_audit`.
- Plan 215 specialists & Inbox (`core/module.ts`, `core/assistant.ts`, `core/assistant-history.ts`, `core/inbox.ts`, `db/schema.ts`): `defineModule` accepts optional `specialist: { description, prompt, context? }`; `assistant.ask`/`askStream` accept `specialist` to scope tools to `${specialist}.*`, inject `specialistAssistantPrompt`, and isolate thread turns under `thread:<writer>:<n>` (`assistant.newThread`). `agent_results` stores optional `source`, `replies` (max 3, actions scoped to writer module), `outcome`, and `undo`; `scopeInboxWriter` adds `resolveByDedupeKey`.
- Plan 221 / 228 cloud routing (`core/assistant.ts`, `modules/ia/service.ts`, `core/cloud-limiter.ts`): `preferred` maps to `lane: 'cloud-first'` (`fallback` to `'local-first'`), gated inside `ia` by the shared rolling 60 s cap (`cloud.perMinute`, default 30, max 40, no wait) and SQLite-persisted 429 pause (60 s doubling to 8 min, one probe, reset on success).
- Step 222 tool building (`core/assistant-tools.ts`, `core/assistant.ts`, `assistant-eval.ts`): live turns and the eval share `assistantTools`, and danger tools never expose `confirmed` in their parameters.
- Instant commands (`core/assistant-instant.ts`): `matchInstant` matches whole normalized Italian sentences for volume, media, lock and light (when available) to registry mutations without a model call; never includes `danger` actions.
- Instant hook in `runAsk` (`core/assistant.ts`): runs right after `assistantActions(app(), await hidden())` when neither `input.clarification` nor `activeSpecialist` is set, executing via `callAgentAction` with no `llmGate` or cloud slot and returning `'success'` or `'action_failed'` without falling back to the model.

## Node link

In `docs/agents/server-node-link.md`: read it before touching `/node/ws`, node pairing, `peers`, `node-hub`, `node-link` or `node-token-file`.
