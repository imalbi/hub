/** Position on the local-day ruler from 06:00 to 24:00. */
export function dayPosition(at: number | Date, reference: number | Date = at) {
  const start = new Date(reference);
  start.setHours(6, 0, 0, 0);
  const end = new Date(reference);
  end.setHours(24, 0, 0, 0);
  return Math.max(0, Math.min(1, (Number(at) - start.getTime()) / (end.getTime() - start.getTime())));
}

export const DAY_PILL_GAP = 6;
export const DAY_MAX_TRACKS = 3;

export type DayPillInput = {
  x: number;
  width: number;
  compactWidth?: number;
  past?: boolean;
};

export type DayPillPlacement = { hidden: false; track: number; x: number; width: number } | { hidden: true };

/**
 * Pack pills in ascending `x` order into the first track where they clear the previous pill by `gap`,
 * up to `maxTracks` tracks. Past items pack with `compactWidth`, and overflow items return `{ hidden: true }`.
 */
export function packPills(
  bandWidth: number,
  items: readonly DayPillInput[],
  options?: { gap?: number; maxTracks?: number },
): DayPillPlacement[] {
  const gap = options?.gap ?? DAY_PILL_GAP;
  const maxTracks = options?.maxTracks ?? DAY_MAX_TRACKS;
  const order = items
    .map((item, index) => ({ item, index }))
    .toSorted((a, b) => a.item.x - b.item.x || a.index - b.index);
  const ends: number[] = [];
  const placements: DayPillPlacement[] = Array.from({ length: items.length }, () => ({ hidden: true }));

  for (const { item, index } of order) {
    const rawWidth = item.past && item.compactWidth !== undefined ? item.compactWidth : item.width;
    const width = Math.max(0, Math.min(rawWidth, bandWidth));
    const x = Math.max(0, Math.min(item.x, bandWidth - width));
    const track = ends.findIndex((end) => x >= end + gap);
    if (track !== -1) {
      ends[track] = x + width;
      placements[index] = { hidden: false, track, x, width };
      continue;
    }
    if (ends.length < maxTracks) {
      const nextTrack = ends.length;
      ends.push(x + width);
      placements[index] = { hidden: false, track: nextTrack, x, width };
    }
  }
  return placements;
}
