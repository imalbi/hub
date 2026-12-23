# Notes (server)

- `about` is one optional source id, record id and title snapshot in the core database; `notes.about` returns open notes for that pair. Removing a referenced record never removes its notes.

- Notes (step 38, `modules/notes/`): built-in `coreDb` module, table `notes` in the core schema (text UUID ids because agents see them). `forDay` is a plain local `YYYY-MM-DD` the client sends (the server's own today only fills a missing one, `localDay` in `notes.ts`); "what is due today" is decided in the web app, so a day change needs no server timer. `source` is `desk` or `agent:<name>` from `ctx.client` (`Locale` for the loopback MCP). Remove sets `removedAt`; `restore` clears it. The `notes` name is taken: a test fixture or private module must not use it (the module-db tests use `memo`).

- For paired `device` callers, router.ts strips `about` to null on open/onOpen and answers [] on about. Study and calendar remain device-readable per Step 45; this notes-specific redaction must not change their permission policy.

- `record-ref.ts` validates persisted source/id/title only; paired open/onOpen additionally cap at four notes before removing reference metadata.
- `forClaude` marks a check left for a later Claude session: agents set it through `notes.add`/`notes.edit` (an edit without it keeps it). The note form has no switch (needs a board first). A session reads them through MCP `notes_open` (root AGENTS.md, "Workflow"): no hook, because on a PC joined to a server the notes are only there and a hook would need a token.
