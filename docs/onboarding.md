# Developer onboarding

The public `hub` repository contains the server, web app, tests, desktop templates and development rules. It runs without access to private repositories.

## 1. Clone and install

Use Git, Node 24 or later and the exact pnpm version pinned in `package.json` (currently 11.1.3). `.node-version` selects Node 24. `@types/node` is pinned to the 24 line, so the type checker matches the runtime.

A fresh install needs registry access unless both locked packages and required registry policy metadata are cached. pnpm 11 release-age and trust checks can still request registry metadata with `--offline`. Dependency build scripts are subject to pnpm build approvals; inspect them before approving. The root `prepare` script configures this checkout's Git hooks, so install inside a Git checkout.

```sh
git clone https://github.com/imalbi/hub.git
cd hub
pnpm install
pnpm check
pnpm demo
```

Installation sets up the Git hooks for privacy checks and verification. The demo seeds two weeks of invented events and notes, warms up `/desk` (up to 60 s), prints local desk/deck URLs and uses fake data and temporary storage; it does not control the desktop. Pass `--full` (`pnpm demo --full`) to also clone the public `hub-shared` catalog into `modules.demo/` (or the address in `HUB_DEMO_CATALOG`) and load its six stand-ins with Studio's example plan.

## 2. Configure a real instance

Copy `config.example.json` to `config.local.json` and fill in your own values. The server selects `HUB_CONFIG` when set, otherwise an existing `$XDG_CONFIG_HOME/hub/config.json` (default `$HOME/.config/hub/config.json`), otherwise the repository fallback. Empty or relative XDG overrides use the home default. An invalid selected config fails rather than falling back. Configuration and databases are gitignored. Keep credentials and device identifiers private. `pnpm dev` starts the real server on loopback with Vite; see the root [README](../README.md) for desktop requirements and trust boundaries.

`.private-words` is an optional private word list for the guard. It stays on its owner's machine; checks work without it.

### Pair a remote computer browser (`owner-desk`)

Opening `/desk` from another computer requires a paired device with the `owner-desk` scope. Only the host loopback interface can mint `owner-desk` codes, either from the `Collega un computer` button on the host's `/desk/devices` page or over SSH:

```bash
ssh <server-host> "curl -sS -X POST http://127.0.0.1:4180/trpc/pairing.createCode -H 'content-type: application/json' -d '{\"scope\":\"owner-desk\"}'"
```

Open `/desk` in the remote computer's browser and enter the 6-digit code. Host-only operations (catalog installation and voice transcription) remain restricted to the server host itself.

### Pair a secondary node

On the secondary machine (for example your PC connecting to an always-on primary server), configure `server.role` as `secondary` with a distinct `server.nodeId` and `server.primary.url`:

```json
{
  "server": {
    "role": "secondary",
    "nodeId": "pc-main",
    "primary": {
      "url": "https://hub.example.test"
    }
  }
}
```

Mint a one-time node pairing code on the primary host loopback (from `/desk/devices` or over SSH), then run `node:pair` on the secondary:

```bash
ssh <server-host> "curl -sS -X POST http://127.0.0.1:4180/trpc/pairing.createCode -H 'content-type: application/json' -d '{\"scope\":\"node\"}'"
pnpm node:pair --code <6 digits>
```

`node:pair` writes the node token atomically with `0600` permissions to `<dirname(HUB_DB)>/node-token` (or `server.primary.tokenFile` if configured) and prints only the node id and expiry. The secondary link refuses to read a token file that has any group or other permission bits set.

With the PC paired, its audio, media and system controls appear on the primary's Deck and Desk while the PC is on, and show "PC spento" with an Accendi PC button (Wake-on-LAN, when a target is configured) while it is off. A primary without a screen mints Deck codes the same way: `-d '{}'` gives a Deck code. To go back to a single machine, set `server.role` to `standalone` on the PC and restart it; nothing is synced between nodes yet.

## 3. Add modules

Read [Writing a module](modules.md) before changing a module. Optional trusted Git catalogs install into `modules.installed/`, with repository clones in `modules.repos/`. No catalog is registered by default. Personal modules belong in the gitignored `modules.local/`. <!-- guard-private: allow Repository-local module directory -->

The owner's private module repository, `hub-local`, is optionally cloned into `modules.local/` and requires explicit access. The owner's plans (vision, approved plans and handoffs) live in a local-only `plans/` folder that is not published. <!-- guard-private: allow Repository-local module directory -->

Neither is required for public development.

## 4. Change and verify

Read `AGENTS.md` first. Authorized collaborators also read the private `plans/VISION.md` and `plans/README.md`. Pull the repositories you have access to before starting; claim a planned step before editing and do not overlap changes to the same files.

Run targeted tests while working, `pnpm check` before handoff and the completion gate required by `AGENTS.md` before committing or pushing. Never commit local configuration or personal fixtures.

The full browser gate also needs Playwright Chromium (`pnpm --filter @hub/e2e exec playwright install chromium`) and its Linux system libraries. Provision those prerequisites explicitly; ordinary `pnpm install` does not install the browser. Screenshot checks depend on the expected fonts and locale; use `LANG=it_IT.UTF-8 LC_TIME=it_IT.UTF-8` for the completion gate.

BugHunter is an optional read-only reference, loaded on demand. Keep any checkout outside global skill directories and load only selected web/API instructions. Do not auto-install skills or start an unsolicited repository audit.

## Platform support

Hub was built on Linux with Hyprland and Caelestia. Windows has not been verified. The clients and fake demo use Node and React; real desktop integrations call Linux tools such as `wpctl`, `playerctl`, `notify-send`, systemd and Hyprland. Optional modules can have additional system dependencies. Porting these integrations is separate from installation.
