export type DeckOrder = Record<string, string[]>;
export type OrderedTile = { id: string; count: number; locked?: boolean };

export function readDeckOrder(raw: string | null): DeckOrder {
  try {
    const value: unknown = JSON.parse(raw ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter(
        (entry): entry is [string, string[]] =>
          Array.isArray(entry[1]) && entry[1].every((id: unknown) => typeof id === 'string'),
      ),
    );
  } catch {
    return {};
  }
}

/** Saved ids never supply components. Missing modules stay in storage for their return. */
export function orderDeck<P extends { id: string; tiles: OrderedTile[] }>(pages: P[], saved: DeckOrder): P[] {
  const remaining = new Map(pages.flatMap((page) => page.tiles.map((tile) => [tile.id, tile] as const)));
  const result = pages.map((page) => ({ ...page, tiles: page.tiles.filter((tile) => tile.locked) }));
  for (const page of result) for (const tile of page.tiles) remaining.delete(tile.id);
  function place(id: string, preferred: string) {
    const tile = remaining.get(id);
    if (!tile) return;
    const fits = (page: P) => page.tiles.reduce((sum, item) => sum + item.count, 0) + tile.count <= 12;
    let target = result.find((page) => page.id === preferred && fits(page)) ?? result.find(fits);
    if (!target) {
      const base = pages.find((page) => page.tiles.some((item) => item.id === id));
      if (!base) return;
      target = { ...base, id: `overflow-${id}`, tiles: [] };
      result.push(target);
    }
    target.tiles.push(tile);
    remaining.delete(id);
  }
  for (const [page, ids] of Object.entries(saved)) for (const id of ids) place(id, page);
  for (const page of pages) for (const tile of page.tiles) place(tile.id, page.id);
  return result;
}

export function rememberDeckOrder(saved: DeckOrder, pages: { id: string; tiles: OrderedTile[] }[]): DeckOrder {
  const active = new Set(pages.flatMap((page) => page.tiles.map((tile) => tile.id)));
  const next = Object.fromEntries(
    Object.entries(saved).map(([page, ids]) => [page, ids.filter((id) => !active.has(id))]),
  );
  for (const page of pages) next[page.id] = [...(next[page.id] ?? []), ...page.tiles.map((tile) => tile.id)];
  return next;
}
