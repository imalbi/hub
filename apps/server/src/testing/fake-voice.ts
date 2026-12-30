import { setTimeout } from 'node:timers/promises';
import type { VoiceDeps } from '../core/voice.ts';

export function createFakeVoice() {
  const control = {
    missing: false,
    silence: false,
    text: 'abbassa il volume',
    delay: 500,
    level: 0,
    levels: [] as number[],
  };
  let lastLevels = control.levels;
  let levelIndex = 0;
  function nextLevel() {
    if (control.levels !== lastLevels) {
      lastLevels = control.levels;
      levelIndex = 0;
    }
    if (control.levels.length > 0 && levelIndex < control.levels.length) {
      return control.levels[levelIndex++] ?? control.level;
    }
    return control.level;
  }
  const deps: VoiceDeps = {
    session: async (_config, signal) => {
      if (control.missing) throw new Error('Fixture audio unavailable');
      return {
        accept: async (_pcm, onLevel) => {
          onLevel?.(nextLevel());
          return false;
        },
        transcribe: async () => {
          await setTimeout(control.delay, undefined, { signal });
          return control.silence ? '' : control.text;
        },
        synthesize: async () => ({ samples: new Float32Array(1), sampleRate: 22050 }),
        close: async () => {},
      };
    },
    capture: async function* (_source, signal) {
      if (control.delay <= 0) {
        yield new Uint8Array(2048);
        return;
      }
      let elapsed = 0;
      while (elapsed < control.delay) {
        const step = Math.min(100, control.delay - elapsed);
        try {
          await setTimeout(step, undefined, { signal });
        } catch {
          return;
        }
        elapsed += step;
        yield new Uint8Array(2048);
      }
    },
    decodeClip: async function* (clip, _mimeType, signal) {
      if (control.missing || clip.byteLength === 0) throw new Error('Fixture audio unavailable');
      signal.throwIfAborted();
      yield new Uint8Array(2048);
    },
    play: async (_samples, _rate, signal) => {
      await setTimeout(control.delay, undefined, { signal });
    },
  };
  return { control, deps };
}
