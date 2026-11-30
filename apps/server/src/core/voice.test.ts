import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createVoice, spokenAnswer, type VoiceDeps } from './voice.ts';
import { openDb } from '../db/index.ts';
import { createAssistantHistory } from './assistant-history.ts';
import { coreConfigSchema } from './config-schema.ts';

const config = () =>
  coreConfigSchema.parse({
    assistant: { enabled: true },
    voice: { enabled: true, modelDir: '/tmp/voice-fixture', input: 'fixture-source' },
  });
const answer = { steps: [{ path: 'audio.setVolume', label: 'Volume', status: 'done' }] } satisfies Parameters<
  typeof spokenAnswer
>[0];
function fixture() {
  const calls: string[] = [];
  const deps: VoiceDeps = {
    session: async () => ({
      accept: async () => {
        calls.push('vad');
        return true;
      },
      transcribe: async () => {
        calls.push('stt');
        return 'abbassa il volume';
      },
      synthesize: async (text) => {
        calls.push(text);
        return { samples: new Float32Array(1), sampleRate: 22050 };
      },
      close: async () => {
        calls.push('close');
      },
    }),
    capture: async function* (source) {
      calls.push(source);
      try {
        yield new Uint8Array(2048);
      } finally {
        calls.push('capture closed');
      }
    },
    play: async () => {
      calls.push('play');
    },
  };
  return { calls, deps };
}
async function settled(voice: ReturnType<typeof createVoice>) {
  for (let i = 0; i < 100; i++) {
    await setImmediate();
    if (['idle', 'disabled', 'muted', 'error'].includes(voice.state().phase)) return;
  }
  assert.fail('Voice did not settle');
}
function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(new Error('fixture abort')), { once: true });
  });
}
void test('one bounded voice turn reuses one assistant call and closes capture/session', async () => {
  const { calls, deps } = fixture();
  const voice = createVoice(config(), deps);
  voice.start(async (text) => {
    calls.push(text);
    return answer;
  });
  assert.throws(() => voice.start(async () => answer), { code: 'CONFLICT' });
  await settled(voice);
  assert.deepEqual(calls, [
    'fixture-source',
    'vad',
    'capture closed',
    'stt',
    'abbassa il volume',
    'Volume: eseguito.',
    'play',
    'close',
  ]);
  assert.deepEqual(voice.state().answer, answer);
  await voice.close();
});
void test('empty transcript never reaches the assistant and errors contain no input', async () => {
  const { deps } = fixture();
  const session = await deps.session(config().voice!, new AbortController().signal);
  deps.session = async () => ({ ...session, transcribe: async () => '' });
  const voice = createVoice(config(), deps);
  voice.start(async () => assert.fail('must not ask'));
  await settled(voice);
  assert.equal(voice.state().error, 'speech');
  assert.equal(voice.state().text, '');
  await voice.close();
});
for (const stage of ['session', 'capturing', 'transcribing', 'thinking', 'speaking'] as const) {
  void test(`cancel during ${stage} closes resources without advancing the turn`, async (t) => {
    const db = openDb(':memory:');
    t.after(() => db.$client.close());
    const history = createAssistantHistory(db, { warn: () => {} });
    const { deps, calls } = fixture();
    const controller = new AbortController();
    const original = deps.session;
    deps.session = async (cfg, signal) => {
      signal.addEventListener('abort', () => controller.abort(), { once: true });
      if (stage === 'session') return waitForAbort(signal);
      const session = await original(cfg, signal);
      return {
        ...session,
        transcribe: stage === 'transcribing' ? () => waitForAbort(signal) : session.transcribe,
        synthesize: stage === 'speaking' ? () => waitForAbort(signal) : session.synthesize,
      };
    };
    if (stage === 'capturing')
      deps.capture = async function* (_source, signal) {
        await waitForAbort(signal);
        yield new Uint8Array();
      };
    const voice = createVoice(config(), deps, history);
    voice.start(stage === 'thinking' ? (_text, signal) => waitForAbort(signal) : async () => answer);
    for (let i = 0; i < 100; i++) {
      await setImmediate();
      if (voice.state().phase === (stage === 'session' ? 'capturing' : stage)) break;
    }
    await voice.cancel();
    assert.equal(voice.state().phase, 'idle');
    assert.equal(controller.signal.aborted, true);
    const [saved] = history.list();
    assert.equal(saved?.status, 'cancelled');
    assert.equal(saved?.request, ['thinking', 'speaking'].includes(stage) ? 'abbassa il volume' : null);
    assert.equal(history.list().length, 1);
    assert.equal(calls.includes('play'), false);
    if (stage !== 'session') assert.equal(calls.at(-1), 'close');
    await voice.close();
  });
}
void test('mute blocks capture and explicit text submission; text works when runtime is disabled', async () => {
  const { deps, calls } = fixture();
  const cfg = config();
  cfg.voice!.enabled = false;
  const voice = createVoice(cfg, deps);
  await voice.mute(true);
  assert.throws(() => voice.start(async () => answer, 'test'), { code: 'PRECONDITION_FAILED' });
  await voice.mute(false);
  voice.start(async () => answer, 'test');
  await settled(voice);
  assert.deepEqual(calls, []);
  assert.deepEqual(voice.state().answer, answer);
  await voice.close();
  assert.throws(() => voice.start(async () => answer, 'test'));
});
void test('30 second capture deadline finishes the utterance and releases capture', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { deps } = fixture();
  let released = false;
  deps.capture = async function* (_source, signal) {
    await new Promise<void>((resolve) =>
      signal.addEventListener(
        'abort',
        () => {
          released = true;
          resolve();
        },
        { once: true },
      ),
    );
    yield new Uint8Array();
  };
  const voice = createVoice(config(), deps);
  voice.start(async () => answer);
  await setImmediate();
  t.mock.timers.tick(30_000);
  await settled(voice);
  assert.equal(released, true);
  assert.deepEqual(voice.state().answer, answer);
  await voice.close();
});
void test('TTS reports actual statuses and never reads model claims or raw results', () => {
  const text = spokenAnswer({
    text: 'SECRET claimed success',
    steps: [
      { path: 'a', label: 'Azione', status: 'awaiting confirmation', result: 'SECRET' },
      { path: 'b', label: 'Seconda', status: 'failed' },
    ],
  });
  assert.equal(text, 'Azione: richiede conferma sullo schermo. Seconda: non riuscito.');
  assert.ok(spokenAnswer({ steps: [], clarification: 'SECRET' }).includes('chiarimento'));
});
void test('missing runtime stays sanitized and text can recover', async () => {
  const { deps } = fixture();
  deps.session = async () => {
    throw new Error('SECRET path');
  };
  const voice = createVoice(config(), deps);
  voice.start(async () => assert.fail());
  await settled(voice);
  assert.equal(voice.state().error, 'audio');
  assert.equal(JSON.stringify(voice.state()).includes('SECRET'), false);
  voice.start(async () => answer, 'test');
  await settled(voice);
  assert.deepEqual(voice.state().answer, answer);
  await voice.close();
});

void test('shutdown aborts a pending assistant and releases the session', async () => {
  const { deps, calls } = fixture();
  const voice = createVoice(config(), deps);
  let asked = false;
  voice.start((_text, signal) => {
    asked = true;
    return waitForAbort(signal);
  });
  for (let i = 0; i < 100; i++) {
    if (asked) break;
    await setImmediate();
  }
  assert.equal(asked, true);
  await voice.close();
  assert.equal(calls.at(-1), 'close');
  assert.throws(() => voice.start(async () => answer));
});
void test('cleanup failures are sanitized and do not retain the turn lock', async () => {
  const { deps } = fixture();
  const original = deps.session;
  deps.session = async (cfg, signal) => ({
    ...(await original(cfg, signal)),
    close: async () => {
      throw new Error('SECRET cleanup path');
    },
  });
  const voice = createVoice(config(), deps);
  voice.start(async () => answer);
  await settled(voice);
  assert.equal(voice.state().error, 'audio');
  assert.equal(JSON.stringify(voice.state()).includes('SECRET'), false);
  voice.start(async () => answer, 'retry');
  await settled(voice);
  assert.deepEqual(voice.state().answer, answer);
  await voice.close();
});
