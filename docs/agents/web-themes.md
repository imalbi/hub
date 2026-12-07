# Themes

From `apps/web/AGENTS.md`; read it before touching themes or theme tokens.

See `src/theme/AGENTS.md`.

- Single-line text that changes in place uses `TextMorph`; long text crossfades as one block on a subject change. Use `FadingLine` for truncated text: its plain text run keeps the ellipsis. Preserve the accessible name and honor reduced motion.

- `PageTab.dayLine` supplies a tab day line; `fallback` tabs disappear when a module contributes a section to that zone. `ModuleUI.mediaUpcoming` supplies the optional large Media widget content. Core shell and widgets never import catalog UI.

- `lib/trpc.ts` enables keepAlive and reconnects on visible-page resume by closing `wsClient.connection.ws`; `wsClient.close()` disables reconnection and completes subscriptions. In the installed tRPC client the connected `connectionState` value is `pending`; the transport state is `open`. Reserve client close for token replacement.

- Deck order (`shell/deck-order.ts`) stores only stable registry ids in `hub.deck.order`; unavailable ids survive edits, unknown ids never supply components, monitors stay on Sistema and each page counts rendered monitor cells toward 12. Module ids use module name, deck id and export index: keep export order stable when retaining saved preferences.
- Deck appearance uses the existing device-local theme provider with a plain default backdrop; Desk keeps its glow default. Never write phone preferences to server config or restore the Desk backdrop implicitly on Deck.
