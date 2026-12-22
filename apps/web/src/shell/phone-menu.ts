/** Listed first in the sheet, one for each row. */
const FIRST = new Set(['overview', 'calendar', 'messages']);
/** Sistema and Lavoro (Siti, Sviluppo) are desk pages: the phone menu leaves them out (owner, 2026-12-22). */
const DESK_ONLY = new Set(['system', 'work']);

/** The zones in the two-column part of the phone page menu. */
export function phoneMenuZones<Zone extends { id: string }>(zones: readonly Zone[]) {
  return zones.filter((zone) => !FIRST.has(zone.id) && !DESK_ONLY.has(zone.id));
}
