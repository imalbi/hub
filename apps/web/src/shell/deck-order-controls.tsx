import { useLayoutEffect, useRef, useState } from 'react';
import { Dialog } from '../components/ui/dialog.tsx';
import { m } from '../paraglide/messages.js';
import { rememberDeckOrder, type DeckOrder, type OrderedTile } from './deck-order.ts';

type Tile = OrderedTile & { label: () => string };
type Page = { id: string; label: () => string; tiles: Tile[] };
const controlClass =
  'min-h-touch min-w-touch rounded-full border border-border bg-surface px-sm text-label text-foreground disabled:opacity-40';

export function DeckOrderControls({
  pages,
  saved,
  onChange,
}: {
  pages: Page[];
  saved: DeckOrder;
  onChange: (order: DeckOrder) => void;
}) {
  const [announcement, setAnnouncement] = useState('');
  const transferred = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!transferred.current) return;
    document.querySelector<HTMLSelectElement>(`select[data-deck-tile="${CSS.escape(transferred.current)}"]`)?.focus();
    transferred.current = null;
  });
  function update(next: Page[]) {
    onChange(rememberDeckOrder(saved, next));
    setAnnouncement(m.deck_order_updated());
  }
  function move(pageIndex: number, tileIndex: number, offset: number) {
    const next = pages.map((page) => ({ ...page, tiles: [...page.tiles] }));
    const tiles = next[pageIndex].tiles;
    const [tile] = tiles.splice(tileIndex, 1);
    tiles.splice(tileIndex + offset, 0, tile);
    update(next);
  }
  function transfer(pageIndex: number, tileIndex: number, targetId: string) {
    const next = pages.map((page) => ({ ...page, tiles: [...page.tiles] }));
    const target = next.find((page) => page.id === targetId);
    const moving = next[pageIndex].tiles[tileIndex];
    if (!target || moving.locked || target.tiles.reduce((sum, item) => sum + item.count, 0) + moving.count > 12) return;
    const [tile] = next[pageIndex].tiles.splice(tileIndex, 1);
    target.tiles.push(tile);
    transferred.current = tile.id;
    update(next);
  }
  return (
    <Dialog
      title={m.deck_order()}
      description={m.deck_local_note()}
      closeLabel={m.deck_close()}
      size="sm"
      trigger={
        <button type="button" className={controlClass}>
          {m.deck_order()}
        </button>
      }
    >
      <div className="flex flex-col gap-xl">
        {pages.map((page, pageIndex) => (
          <section key={page.id} className="flex flex-col gap-sm">
            <h3 className="text-title">{page.label()}</h3>
            {page.tiles
              .filter((tile) => !tile.locked)
              .map((tile) => {
                const index = page.tiles.indexOf(tile);
                return (
                  <div key={tile.id} className="flex flex-col gap-xs border-b border-border pb-sm">
                    <span className="text-label">{tile.label()}</span>
                    <div className="flex flex-wrap gap-xs">
                      <button
                        type="button"
                        className={controlClass}
                        aria-label={m.deck_before({ tile: tile.label() })}
                        disabled={index === 0 || page.tiles[index - 1]?.locked}
                        onClick={() => move(pageIndex, index, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className={controlClass}
                        aria-label={m.deck_after({ tile: tile.label() })}
                        disabled={index === page.tiles.length - 1 || page.tiles[index + 1]?.locked}
                        onClick={() => move(pageIndex, index, 1)}
                      >
                        ↓
                      </button>
                      {/* raw-field: the deck is an old iPhone, its native picker is better there */}
                      <select
                        className={controlClass}
                        aria-label={m.deck_other_page({ tile: tile.label() })}
                        data-deck-tile={tile.id}
                        value={page.id}
                        onChange={(event) => transfer(pageIndex, index, event.target.value)}
                      >
                        {pages.map((target) => (
                          <option
                            key={target.id}
                            value={target.id}
                            disabled={
                              target.id !== page.id &&
                              target.tiles.reduce((sum, item) => sum + item.count, 0) + tile.count > 12
                            }
                          >
                            {target.label()}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                );
              })}
          </section>
        ))}
        <button
          type="button"
          className={controlClass}
          onClick={() => {
            onChange({});
            setAnnouncement(m.deck_order_updated());
          }}
        >
          {m.deck_reset_order()}
        </button>
        <output className="sr-only">{announcement}</output>
      </div>
    </Dialog>
  );
}
