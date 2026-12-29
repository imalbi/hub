export type SelectionRect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
};

export type SelectionLines = {
  first: SelectionRect;
  last: SelectionRect;
};

export type SelectionBarPlacement = {
  left: number;
  top: number;
  side: 'top' | 'bottom';
};

/** Groups client rects into the visual first and last selected lines. */
export function selectionLines(rects: readonly SelectionRect[]): SelectionLines | null {
  const valid = rects.filter((rect) => rect.right > rect.left && rect.bottom > rect.top);
  if (valid.length === 0) return null;

  const firstValid = valid[0];
  if (!firstValid) return null;
  let firstAnchor = firstValid;
  let lastAnchor = firstValid;
  for (const rect of valid) {
    if (rect.top < firstAnchor.top) firstAnchor = rect;
    if (rect.bottom > lastAnchor.bottom) lastAnchor = rect;
  }

  const firstTol = Math.min(4, (firstAnchor.bottom - firstAnchor.top) / 2);
  const lastTol = Math.min(4, (lastAnchor.bottom - lastAnchor.top) / 2);

  let first: SelectionRect = { ...firstAnchor };
  let last: SelectionRect = { ...lastAnchor };
  for (const rect of valid) {
    if (Math.abs(rect.top - firstAnchor.top) <= firstTol) {
      first = {
        left: Math.min(first.left, rect.left),
        top: Math.min(first.top, rect.top),
        right: Math.max(first.right, rect.right),
        bottom: Math.max(first.bottom, rect.bottom),
      };
    }
    if (Math.abs(rect.bottom - lastAnchor.bottom) <= lastTol) {
      last = {
        left: Math.min(last.left, rect.left),
        top: Math.min(last.top, rect.top),
        right: Math.max(last.right, rect.right),
        bottom: Math.max(last.bottom, rect.bottom),
      };
    }
  }
  return { first, last };
}

/** Places the bar 8px above the first selected line (or below the last when out of room above). */
export function placeSelectionBar(
  lines: SelectionLines,
  bar: { width: number; height: number },
  bounds: SelectionRect,
  gap = 8,
): SelectionBarPlacement | null {
  if (lines.last.bottom <= bounds.top || lines.first.top >= bounds.bottom) return null;

  const rawCenterX = (lines.first.left + lines.first.right) / 2;
  const minCenter = bounds.left + bar.width / 2;
  const maxCenter = bounds.right - bar.width / 2;
  const left =
    minCenter <= maxCenter ? Math.max(minCenter, Math.min(maxCenter, rawCenterX)) : (bounds.left + bounds.right) / 2;

  const roomAbove = lines.first.top - gap - bounds.top;
  const roomBelow = bounds.bottom - (lines.last.bottom + gap);
  const fitsAbove = roomAbove >= bar.height;
  const side: 'top' | 'bottom' = fitsAbove || (roomBelow < bar.height && roomAbove > roomBelow) ? 'top' : 'bottom';
  const top = side === 'top' ? lines.first.top - gap : lines.last.bottom + gap;
  return { left: Math.round(left * 100) / 100, top: Math.round(top * 100) / 100, side };
}

/** Cuts note text to `maxLength` characters with "..." included when longer. */
export function truncateNoteText(text: string, maxLength = 280): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, maxLength - 3)}...`;
}

/** Appends a quoted selection to an existing composer draft without discarding what was typed. */
export function appendQuotedDraft(current: string, quote: string): string {
  const trimmed = quote.trim();
  if (!trimmed) return current;
  const quoted = `«${trimmed}»\n`;
  if (!current) return quoted;
  return current.endsWith('\n') ? `${current}${quoted}` : `${current}\n${quoted}`;
}
