# Calendar (web)

- `calendar-aside.tsx` is shared by Agenda and Settimana; Settimana fetches the union of its week/30-day preview and the mini month. Keep the explicit upper bound on `Poi` in `week.tsx`, otherwise browsing a future mini month leaks distant events into the preview.

- `modules/calendar/month.tsx`, `week.tsx`, `agenda.tsx` each fetch their own range; the month's chip capacity hook lives in `MonthView` because it measures a ref in an effect that runs once. A shift (own event, kind `shift`) is a `DayEntry` with `kind: 'shift'`, `title` the person and `span` its text; the month grid filters it out of chips and "+N" but keeps it in the day panel. `filterEntries`/`Show` (Mostra) apply to week and agenda only.
- `view-state.ts` reads and writes localStorage in try/catch; a hook returned as an object must use arrow properties (`setView: (v) => ...`) or the type-aware lint flags the destructured method as unbound.
- `event-dialog.tsx` requires a scope for an occurrence before saving or removing. Whole-series editing uses the rule returned with `calendar.range`; occurrence edits and removals go through the dedicated actions so skips and undo stay consistent.
- `today.tsx` includes shifts in Oggi since step 87, in the server's mixed time order; shift names come from `person`.
- `widget.tsx` (`CalendarWidget` in `small`/`medium`/`large`) uses `WIDGET_DAYS` (`14`), `widgetDayLabel`, `upcomingEntries`, and `nextCalendarEntry` from `days.ts`: it excludes shifts (`shift: false`, plan 55 decision 2), reads time through `useNow('clock')`, mounts `useContributions(range).sources` alongside all non-error views so module contributions load early, and avoids a module import cycle (`modules.ts` -> `contributions.tsx` -> `enabled-modules.ts` -> `modules.ts`) by exposing lazy `CalendarWidgetSlot` in `zone.tsx`.

- `day-notes.tsx` reuses forDay post-its and only the ready Brief whose stored day matches. The day URL is validated and selects that month; it never assigns dates to contributed records. Month navigation wraps at narrower Desk widths so the selected-day panel stays inside the viewport.
