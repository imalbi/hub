export const CLOUD_PAUSE_BASE_MS = 60_000;
export const CLOUD_PAUSE_MAX_MS = 480_000;

export type CloudPauseState = {
  until: number;
  nextMs: number;
};

export type CloudPauseOutcome = 'ok' | '429';

export const initialCloudPause: CloudPauseState = {
  until: 0,
  nextMs: CLOUD_PAUSE_BASE_MS,
};

/** Whether the cloud provider is currently paused at `now`. */
export function isCloudPaused(state: CloudPauseState, now: number): boolean {
  return now < state.until;
}

/** Pure transition for cloud 429 exponential backoff (60 s up to 8 min, reset on success). */
export function nextCloudPause(state: CloudPauseState, now: number, outcome: CloudPauseOutcome): CloudPauseState {
  if (outcome === 'ok') return initialCloudPause;
  const duration = Math.min(state.nextMs, CLOUD_PAUSE_MAX_MS);
  return {
    until: now + duration,
    nextMs: Math.min(duration * 2, CLOUD_PAUSE_MAX_MS),
  };
}
