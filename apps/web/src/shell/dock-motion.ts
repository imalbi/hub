/** One spring for everything that moves in the dock, so chips, highlight and handle settle together. */
export const DOCK_SPRING = { type: 'spring', bounce: 0.15, duration: 0.45 } as const;

/**
 * Seconds the highlight takes to jump `chips` chip widths. A spring has the same settling time at any distance, so a long
 * jump moved much faster than a short one: the time grows with the square root of the distance (one chip keeps 0.45 s).
 */
export function highlightDuration(chips: number) {
  return DOCK_SPRING.duration - 0.25 + 0.25 * Math.sqrt(Math.max(1, chips));
}
