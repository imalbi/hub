/**
 * End of speech from the signal level, next to the Silero VAD: the VAD can miss the first phrase of a capture
 * (owner, 2026-12-02: a single request never ended the capture, a repeated one did). Speech is a frame well above
 * the quietest frame heard so far; the capture ends after enough speech followed by a run of quiet frames.
 * Calibrated 2026-12-04 on the desk webcam mic (mono downmix): speech peaks 0.002 to 0.007 RMS, room noise under 0.0005,
 * so the levels sit near 0.001. A mic with another gain needs new numbers: measure frames above 0.001 against silence.
 */
const SPEECH_RATIO = 2;
const QUIET_RATIO = 2;
const MIN_SPEECH_LEVEL = 0.0008;
const MIN_FLOOR = 0.0005;
const FULL_SCALE_RMS = 0.01;

export function createEndpoint({ frame = 512, rate = 16000, speechMs = 300, silenceMs = 1000 } = {}) {
  const frameMs = (frame / rate) * 1000;
  const speechFrames = Math.ceil(speechMs / frameMs);
  const silenceFrames = Math.ceil(silenceMs / frameMs);
  let floor = Infinity;
  let speech = 0;
  let quiet = 0;
  let lastLevel = 0;
  return {
    /** Feeds one frame; true once the speaker has stopped. */
    push(samples: Float32Array) {
      let sum = 0;
      for (const value of samples) sum += value * value;
      const rms = Math.sqrt(sum / samples.length);
      lastLevel = samples.length > 0 ? Math.min(1, rms / FULL_SCALE_RMS) : 0;
      floor = Math.max(MIN_FLOOR, Math.min(floor, rms));
      if (rms > Math.max(floor * SPEECH_RATIO, MIN_SPEECH_LEVEL)) {
        speech++;
        quiet = 0;
      } else if (rms < floor * QUIET_RATIO) quiet++;
      return speech >= speechFrames && quiet >= silenceFrames;
    },
    /** Normalized RMS level (0 to 1) from the latest pushed frame. */
    level: () => lastLevel,
    /** Whether the capture held any speech: Whisper invents text on silence, so silence is never transcribed. */
    heard: () => speech >= speechFrames,
  };
}
