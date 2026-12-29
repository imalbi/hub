export const DIAL_MIN_MINUTES = 5;
export const DIAL_MAX_MINUTES = 1440;
export const DIAL_STEP_MINUTES = 5;
export const DIAL_LAP_MINUTES = 60;

export function clampDialMinutes(minutes: number): number {
  return Math.min(DIAL_MAX_MINUTES, Math.max(DIAL_MIN_MINUTES, minutes));
}

export function snapDialMinutes(minutes: number): number {
  return clampDialMinutes(Math.round(minutes / DIAL_STEP_MINUTES) * DIAL_STEP_MINUTES);
}

/** Degrees clockwise from 12 o'clock (0..360) for a pointer relative to the dial box. */
export function pointerAngle(
  clientX: number,
  clientY: number,
  rect: { x: number; y: number; width: number; height: number },
): number {
  return (
    ((Math.atan2(clientX - rect.x - rect.width / 2, rect.y + rect.height / 2 - clientY) * 180) / Math.PI + 360) % 360
  );
}

/** Starting minutes for a pointer down at `angleDeg`: presses near twelve stay on the nearest end of the hour. */
export function startDialDrag(currentMinutes: number, angleDeg: number): number {
  const lap = Math.floor((Math.max(1, currentMinutes) - 1) / DIAL_LAP_MINUTES) * DIAL_LAP_MINUTES;
  let target = lap + angleDeg / 6;
  if (target - currentMinutes > 30) target -= DIAL_LAP_MINUTES;
  else if (currentMinutes - target > 30) target += DIAL_LAP_MINUTES;
  return clampDialMinutes(target);
}

/** Accumulates signed shortest-arc pointer movement so drags cross twelve and span multiple hours. */
export function stepDialDrag(rawMinutes: number, prevAngleDeg: number, nextAngleDeg: number): number {
  const deltaDeg = ((nextAngleDeg - prevAngleDeg + 540) % 360) - 180;
  return clampDialMinutes(rawMinutes + deltaDeg / 6);
}

export function dialProgress(minutes: number): number {
  if (minutes <= 0) return 0;
  const inLap = minutes % DIAL_LAP_MINUTES;
  return inLap === 0 ? 1 : inLap / DIAL_LAP_MINUTES;
}

export function dialKeyMinutes(currentMinutes: number, key: string): number | null {
  const steps: Record<string, number> = {
    ArrowUp: DIAL_STEP_MINUTES,
    ArrowRight: DIAL_STEP_MINUTES,
    ArrowDown: -DIAL_STEP_MINUTES,
    ArrowLeft: -DIAL_STEP_MINUTES,
    PageUp: 15,
    PageDown: -15,
  };
  const step = steps[key];
  if (step !== undefined) {
    return clampDialMinutes(
      step > 0
        ? Math.floor(currentMinutes / DIAL_STEP_MINUTES) * DIAL_STEP_MINUTES + step
        : Math.ceil(currentMinutes / DIAL_STEP_MINUTES) * DIAL_STEP_MINUTES + step,
    );
  }
  if (key === 'Home') return DIAL_MIN_MINUTES;
  return null;
}
