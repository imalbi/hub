/** Formats a list of participant names as "con A", "con A e B", or "con A, B e C". */
export function formatWith(names: readonly string[]): string | null {
  if (names.length === 0) return null;
  if (names.length === 1) return `con ${names[0]}`;
  return `con ${names.slice(0, -1).join(', ')} e ${names[names.length - 1]}`;
}

/** True when two participant lists represent the same ordered names (trimmed, ignoring case). */
export function sameNameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((name, index) => name.trim().toLowerCase() === (b[index] ?? '').trim().toLowerCase());
}

/** Builds a lookup from eventId to participant names from `calendar.withPeople` rows. */
export function peopleByEvent(
  rows: readonly { eventId: string; people: readonly { name: string }[] }[] | undefined,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (!rows) return map;
  for (const row of rows)
    map.set(
      row.eventId,
      row.people.map((person) => person.name),
    );
  return map;
}
