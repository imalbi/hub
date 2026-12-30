import { time } from '../modules/media/player-bar.tsx';
import { m } from '../paraglide/messages.js';

export const MAX_VOICE_CLIP_MS = 30_000;
export const VOICE_MIN_BAR_PX = 2;
export const VOICE_MAX_BAR_PX = 28;
export const PHONE_LEVEL_BAR_COUNT = 48;
export const DESK_LEVEL_BAR_COUNT = 66;

export const formatVoiceTime = (ms: number) => time(Math.min(MAX_VOICE_CLIP_MS, Math.max(0, ms)) / 1000);

export const MAX_VOICE_TIME_LABEL = formatVoiceTime(MAX_VOICE_CLIP_MS);

/** Shared level bars, clip progress bar, and elapsed/limit clock driven through DOM refs to avoid per-frame re-renders. */
export function VoiceMeter({
  barCount = PHONE_LEVEL_BAR_COUNT,
  hasLevel = true,
  nearLimit = false,
  bindLevels,
  bindProgress,
  bindClock,
}: {
  barCount?: number;
  hasLevel?: boolean;
  nearLimit?: boolean;
  bindLevels?: (node: HTMLSpanElement | null) => void;
  bindProgress?: (node: HTMLSpanElement | null) => void;
  bindClock?: (node: HTMLSpanElement | null) => void;
}) {
  const barKeys = Array.from({ length: barCount }, (_, index) => index);
  return (
    <>
      {hasLevel && (
        <div className="flex min-w-0 flex-1 flex-col justify-center gap-3xs">
          <span
            ref={bindLevels}
            data-voice-levels
            aria-hidden="true"
            className="flex h-xl items-center justify-end gap-3xs overflow-hidden"
          >
            {barKeys.map((key) => (
              <span
                key={key}
                className={`h-3xs w-3xs shrink-0 rounded-full ${nearLimit ? 'bg-danger' : 'bg-foreground'}`}
              />
            ))}
          </span>
          <span aria-hidden="true" className="h-3xs w-full overflow-hidden rounded-full bg-muted">
            <span
              ref={bindProgress}
              data-voice-progress
              className={`block h-full origin-left rounded-full ${nearLimit ? 'bg-danger' : 'bg-foreground'}`}
              style={{ transform: 'scaleX(0)' }}
            />
          </span>
        </div>
      )}
      <span
        role="timer"
        data-near-limit={nearLimit ? 'true' : undefined}
        className={`text-figure whitespace-nowrap ${hasLevel ? '' : 'flex-1 text-center'} ${
          nearLimit ? 'text-danger' : 'text-foreground'
        }`}
      >
        <span ref={bindClock}>0:00</span>{' '}
        <span className={nearLimit ? 'text-danger/80' : 'text-muted-foreground'}>
          {m.phone_voice_limit({ limit: MAX_VOICE_TIME_LABEL })}
        </span>
      </span>
    </>
  );
}
