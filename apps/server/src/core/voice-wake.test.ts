import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { coreConfigSchema } from './config-schema.ts';
import { createVoice, type VoiceDeps } from './voice.ts';

function waitForAbort(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}
async function until(check: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await setImmediate();
  }
  assert.fail('Wake fixture did not settle');
}
function fixture() {
  const config = coreConfigSchema.parse({
    assistant: { enabled: true },
    voice: {
      enabled: true,
      modelDir: '/tmp/voice-fixture',
      input: 'fixture',
      wake: { enabled: true, modelDir: '/tmp/wake-fixture' },
    },
  });
  const calls: string[] = [];
  let wakeCount = 0;
  let microphones = 0;
  let maximumMicrophones = 0;
  const deps: VoiceDeps = {
    wake: async () => {
      wakeCount++;
      calls.push(`wake ${wakeCount}`);
      return {
        accept: async () => wakeCount === 1,
        close: async () => {
          calls.push('wake closed');
        },
      };
    },
    capture: async function* (_source, signal, continuous) {
      microphones++;
      maximumMicrophones = Math.max(maximumMicrophones, microphones);
      calls.push(continuous ? 'listen' : 'capture');
      try {
        yield new Uint8Array(2048);
        await waitForAbort(signal);
      } finally {
        microphones--;
        calls.push(continuous ? 'listen closed' : 'capture closed');
      }
    },
    session: async () => ({
      accept: async () => true,
      transcribe: async () => 'test request',
      synthesize: async () => ({ samples: new Float32Array(1), sampleRate: 22050 }),
      close: async () => {
        calls.push('turn closed');
      },
    }),
    play: async () => {
      calls.push('play');
    },
  };
  return { config, calls, deps, microphones: () => microphones, maximumMicrophones: () => maximumMicrophones };
}
void test('wake owns one microphone, starts one normal turn and discards all detection state across playback', async (t) => {
  const f = fixture();
  let releasePlayback = () => {};
  f.deps.play = (_pcm, _rate, signal) =>
    new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true });
      f.calls.push('play');
      releasePlayback = resolve;
    });
  const voice = createVoice(f.config, f.deps);
  t.after(() => voice.close());
  let asked = 0;
  voice.listen(async (text) => {
    asked++;
    assert.equal(text, 'test request');
    return { steps: [] };
  });
  await until(() => f.calls.includes('play'));
  assert.equal(f.microphones(), 0);
  assert.deepEqual(f.calls, ['wake 1', 'listen', 'listen closed', 'wake closed', 'capture', 'capture closed', 'play']);
  await setImmediate();
  assert.equal(f.calls.filter((call) => /^wake \d/u.test(call)).length, 1);
  releasePlayback();
  await until(() => f.calls.includes('wake 2'));
  assert.equal(asked, 1);
  assert.equal(f.maximumMicrophones(), 1);
  assert.ok(f.calls.indexOf('turn closed') < f.calls.indexOf('wake 2'));
  await voice.mute(true);
  assert.equal(f.microphones(), 0);
  assert.equal(voice.state().phase, 'muted');
  assert.throws(() => voice.start(async () => ({ steps: [] })));
  await voice.mute(false);
  await until(() => f.calls.includes('wake 3'));
  await voice.close();
  assert.equal(f.microphones(), 0);
  assert.equal(f.calls.at(-1), 'wake closed');
});
void test('manual turn waits for detector shutdown and cancellation during playback resumes fresh listening', async (t) => {
  const f = fixture();
  f.deps.wake = async () => ({
    accept: async () => false,
    close: async () => {
      await setImmediate();
      f.calls.push('wake closed');
    },
  });
  f.deps.play = async (_pcm, _rate, signal) => {
    f.calls.push('play');
    await waitForAbort(signal);
  };
  const voice = createVoice(f.config, f.deps);
  t.after(() => voice.close());
  const ask = async () => ({ steps: [] });
  voice.listen(ask);
  await until(() => f.calls.includes('listen'));
  voice.start(ask);
  await until(() => f.calls.includes('play'));
  assert.ok(f.calls.indexOf('wake closed') < f.calls.indexOf('capture'));
  assert.equal(f.microphones(), 0);
  await voice.cancel();
  await until(() => f.calls.filter((call) => call === 'listen').length === 2);
  assert.equal(f.maximumMicrophones(), 1);
});
void test('detector failure is sanitized, does not retry in a loop, and mute toggle recovers', async (t) => {
  const f = fixture();
  let attempts = 0;
  f.deps.wake = async () => {
    attempts++;
    throw new Error('SECRET provider path');
  };
  const voice = createVoice(f.config, f.deps);
  t.after(() => voice.close());
  voice.listen(async () => assert.fail('must not submit'));
  await until(() => voice.state().phase === 'error');
  await setImmediate();
  assert.equal(attempts, 1);
  assert.equal(JSON.stringify(voice.state()).includes('SECRET'), false);
  await voice.mute(true);
  await voice.mute(false);
  await until(() => attempts === 2);
  assert.equal(f.microphones(), 0);
});
void test('disabled wake and assistant never initialize detection', async () => {
  for (const disabled of ['wake', 'assistant', 'voice']) {
    const f = fixture();
    if (disabled === 'wake') f.config.voice!.wake!.enabled = false;
    if (disabled === 'voice') f.config.voice!.enabled = false;
    if (disabled === 'assistant') f.config.assistant.enabled = false;
    const voice = createVoice(f.config, f.deps);
    voice.listen(async () => assert.fail());
    await setImmediate();
    assert.deepEqual(f.calls, []);
    await voice.close();
  }
});
void test('oversized wake frames close capture and detector without submitting a request', async (t) => {
  const f = fixture();
  let accepted = false;
  f.deps.wake = async () => ({
    accept: async () => {
      accepted = true;
      return false;
    },
    close: async () => {
      f.calls.push('wake closed');
    },
  });
  f.deps.capture = async function* () {
    yield new Uint8Array(65537);
  };
  const voice = createVoice(f.config, f.deps);
  t.after(() => voice.close());
  voice.listen(async () => assert.fail('must not submit'));
  await until(() => f.calls.includes('wake closed'));
  assert.equal(voice.state().error, 'audio');
  assert.equal(accepted, false);
});
void test('shutdown during detector initialization waits for its cleanup and never opens capture', async () => {
  const f = fixture();
  let release = () => {};
  f.deps.wake = async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      accept: async () => false,
      close: async () => {
        f.calls.push('wake closed');
      },
    };
  };
  const voice = createVoice(f.config, f.deps);
  voice.listen(async () => assert.fail('must not submit'));
  const closing = voice.close();
  release();
  await closing;
  assert.deepEqual(f.calls, ['wake closed']);
  assert.equal(f.microphones(), 0);
});
