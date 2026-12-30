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
void test('a spoken turn reads the answer, never a raw result', () => {
  const read = { path: 'a', label: 'Agenda', status: 'done', result: 'SECRET' } as const;
  assert.equal(spokenAnswer({ steps: [], text: 'Oggi è giovedì.' }), 'Oggi è giovedì.');
  assert.equal(
    spokenAnswer({ steps: [read], text: 'Hai due impegni:\nPalestra\nCena' }),
    'Hai due impegni: Palestra. Cena',
  );
  assert.equal(spokenAnswer({ steps: [], clarification: 'Quale brano?' }), 'Quale brano?');
  assert.equal(spokenAnswer({ steps: [read] }), 'Agenda: eseguito.');
});
void test('a spoken turn says what did not go through before the answer', () => {
  const text = spokenAnswer({
    text: 'Domani sei libero.',
    steps: [
      { path: 'a', label: 'Azione', status: 'awaiting confirmation', result: 'SECRET' },
      { path: 'b', label: 'Seconda', status: 'failed' },
      { path: 'c', label: 'Terza', status: 'done' },
    ],
  });
  assert.equal(text, 'Azione: richiede conferma sullo schermo. Seconda: non riuscito. Domani sei libero.');
});
void test('a long spoken answer fits the voice worker and stops at a sentence', () => {
  const long = spokenAnswer({ steps: [], text: 'Una frase di prova. '.repeat(60) });
  assert.ok(long.length <= 400);
  assert.ok(long.endsWith('Una frase di prova. Il resto è sullo schermo.'));
  const unbroken = spokenAnswer({ steps: [], text: 'a'.repeat(900) });
  assert.ok(unbroken.length <= 400 && unbroken.endsWith(' Il resto è sullo schermo.'));
});
void test('a typed question stays silent with the voice on', async () => {
  const { calls, deps } = fixture();
  const voice = createVoice(config(), deps);
  voice.start(async () => ({ steps: [], text: 'Oggi è giovedì.' }), 'che giorno è oggi');
  await settled(voice);
  assert.deepEqual(calls, []);
  assert.equal(voice.state().answer?.text, 'Oggi è giovedì.');
  assert.equal(voice.state().phase, 'idle');
  await voice.close();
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

void test('level stays 0 outside capture, clamps updates during capture, and throttles to ~10/s', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(1_000);
  const { deps } = fixture();
  const seen: number[] = [];
  let releaseCapture!: () => void;
  let markAccepted!: () => void;
  const accepted = new Promise<void>((resolve) => {
    markAccepted = resolve;
  });
  const captureEnded = new Promise<void>((resolve) => {
    releaseCapture = resolve;
  });
  deps.session = async () => ({
    accept: async (_pcm, onLevel) => {
      onLevel?.(0.4);
      onLevel?.(0.9);
      await setImmediate();
      t.mock.timers.tick(50);
      onLevel?.(0.8);
      t.mock.timers.tick(60);
      onLevel?.(1.5);
      await setImmediate();
      markAccepted();
      await captureEnded;
      onLevel?.(-0.2);
      return true;
    },
    transcribe: async () => 'abbassa il volume',
    synthesize: async () => ({ samples: new Float32Array(1), sampleRate: 22050 }),
    close: async () => {},
  });
  const voice = createVoice(config(), deps);
  assert.equal(voice.state().level, 0);
  const controller = new AbortController();
  const stream = voice.subscribe(controller.signal);
  const collector = (async () => {
    for await (const next of stream) {
      if (next.phase === 'capturing') seen.push(next.level);
    }
  })();
  voice.start(async () => answer);
  await accepted;
  assert.equal(voice.state().level, 1);
  assert.deepEqual(
    seen.filter((v) => v > 0),
    [0.4, 1],
  );
  t.mock.timers.tick(100);
  releaseCapture();
  await settled(voice);
  assert.equal(voice.state().level, 0);
  controller.abort();
  await collector.catch(() => {});
  await voice.close();
});
