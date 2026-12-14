import { setTimeout } from 'node:timers/promises';
import type { VoiceDeps } from '../core/voice.ts';

export function createFakeVoice() {
  const control = { missing: false, silence: false, text: 'abbassa il volume', delay: 500 };
  const deps: VoiceDeps = {
    session: async (_config, signal) => {
      if (control.missing) throw new Error('Fixture audio unavailable');
      return {
        accept: async () => true,
        transcribe: async () => {
          await setTimeout(control.delay, undefined, { signal });
          return control.silence ? '' : control.text;
        },
        synthesize: async () => ({ samples: new Float32Array(1), sampleRate: 22050 }),
        close: async () => {},
      };
    },
    capture: async function* (_source, signal) {
      try {
        await setTimeout(control.delay, undefined, { signal });
      } catch {
        return;
      }
      yield new Uint8Array(2048);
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
