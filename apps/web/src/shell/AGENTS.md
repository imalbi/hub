# Shell (web)

- `PageSurface` wraps the plain-page `data-page-scroller` in a rounded clipping frame (`clip-path: inset(0 round var(--radius-xl))`: `overflow: hidden` plus a radius does not cut a child's scrollbar in Chromium, it stayed square over the corners, step 75); the inner scroller reserves the gutter and shows the desk scrollbar pill from `index.css` (owner, 2026-12-01; it replaced the default-width native bar of 2026-11-17 at the same 15px gutter). Its opaque sticky band includes `TabBarRow` and uses `ResizeObserver` for focus-safe scroll padding. The inner scroller is the only horizontal padding owner; the sticky band has no compensating margins or horizontal padding. Multi-pane `fill` and `float` pages keep their own scrollers: reserve stable gutters on large page panes only, leaving calendar cells, forms automatic. All Desk routes supply `data-fill`; `desk.tsx` clips an unconditional full-height grid instead of supplying a fallback scroller.
- `shifts-card.tsx` draws only `calendar.addShifts` proposals (board A of plan 270), every other proposal stays in `proposal-card.tsx`. It holds the room for the calendar's answer from the first render: the thread scrolls to its end once, so a card that grew later left Salva under the message field. Modifica returns to the card instead of saving, because another day can have another shift to replace.
- `DeskShell` owns the persistent island and `PageSurface` portals its content into it through `IslandContext`; surfaces remain inside their pages to preserve sizing context.
- `ZoneTabs` restores tab focus after selection: switching between a plain and a multi-pane tab replaces the band subtree, which would otherwise drop keyboard focus.
- NumberRoll stacks every digit 0 to 9 in an absolutely placed strip (about 5000 px at hero size): its container must clip (`.instrument-dial` has `overflow: clip`) or a page scroller grows to the strip's height.
- `ContentBoundary` isolates each module zone/tab/widget and each Deck tile/extra; retry remounts the failed child while the shell and sibling controls stay usable. Keep successful renders wrapper-free so grid geometry stays unchanged. Panoramica layout saves share a mutation scope; only the last settled save invalidates the optimistic board, restoring persisted state after failure without overwriting queued edits.
- Single-tab `ZoneTabs` pages mount a hidden island holding only the `TabBarActions` slot (`islandEmpty`); it shows when a page portals controls into it. The calendar header (`modules/calendar/header.tsx`, Agenda's switch) lives there, which gives the month grid the room the island reserves. Pages that portal into the island asynchronously set `reserveIsland: true` on their zone/section (`PageTab`), so `PageSurface` reserves desk `pt-frame-clear` and `scroll-padding-top` from the first frame while `hasIsland` stays tied to `!islandEmpty`.

## Command palette and voice

In `docs/agents/web-shell-palette.md`: read it before touching the command palette, its records, or the voice entry.

## Dock and rail

In `docs/agents/web-shell-dock.md`: read it before touching the dock, its chips or motion, the rail, or dock clearance.

## Assistant, chat and approvals

In `docs/agents/web-shell-assistant.md`: read it before touching agent confirmations, the chat client, proposal cards, follow-ups or the Inbox.

## Deck pages and PWA

In `docs/agents/web-shell-deck.md`: read it before touching the Deck frame, its pages, tile placement or the PWA files.

## Panoramica board and day line

In `docs/agents/web-shell-board.md`: read it before touching the Panoramica board, the day line, Oggi or the core widgets.

- An unknown desk address returns `page-not-found.tsx` instead of throwing `notFound()`: a throw logs a console error and the `/desk` boundary replaces the whole frame.
- `PageSurface` takes `phoneTop?: 'outer' | 'inner'` (default `'outer'`); pass `'inner'` when the page's own layers paint an opaque background (`desk.assistant.tsx` `.inbox-layer`) so `--spacing-phone-top` sits inside the layer instead of exposing the shell gradient behind the clock. `.desk-notice + *` (`index.css`) zeroes `--spacing-phone-top` and inherits into the layer.
