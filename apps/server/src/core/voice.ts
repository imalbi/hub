import { TRPCError } from '@trpc/server';
import type { AssistantAnswer } from './assistant.ts';
import type { CoreConfig } from './config-schema.ts';
import { createLiveHub } from './live.ts';

export type VoiceConfig = NonNullable<CoreConfig['voice']>;
export type VoiceSession = {
  accept: (pcm: Uint8Array) => Promise<boolean>;
  transcribe: () => Promise<string>;
  synthesize: (text: string) => Promise<{ samples: Float32Array; sampleRate: number }>;
  close: () => Promise<void>;
};
export type VoiceDeps = {
  session: (config: VoiceConfig, signal: AbortSignal) => Promise<VoiceSession>;
  capture: (source: string, signal: AbortSignal) => AsyncIterable<Uint8Array>;
  play: (samples: Float32Array, sampleRate: number, signal: AbortSignal) => Promise<void>;
};
type Phase = 'disabled' | 'idle' | 'capturing' | 'transcribing' | 'thinking' | 'speaking' | 'muted' | 'error';
type VoiceState = {
  enabled: boolean;
  assistantEnabled: boolean;
  muted: boolean;
  phase: Phase;
  error: 'audio' | 'speech' | 'assistant' | null;
  text: string;
  answer: AssistantAnswer | null;
};
type Ask = (text: string, signal: AbortSignal) => Promise<AssistantAnswer>;

// Speak only execution status, never raw tool results or model-authored success claims.
export function spokenAnswer(answer: AssistantAnswer) {
  const statuses = {
    done: 'eseguito',
    'awaiting confirmation': 'richiede conferma sullo schermo',
    refused: 'rifiutato',
    failed: 'non riuscito',
    skipped: 'non eseguito',
  };
  if (answer.steps.length)
    return answer.steps
      .slice(0, 3)
      .map((step) => `${step.label.slice(0, 80)}: ${statuses[step.status]}.`)
      .join(' ');
  return answer.clarification
    ? 'Serve un chiarimento. Leggi la domanda sullo schermo.'
    : 'Nessuna azione eseguita. Leggi la risposta sullo schermo.';
}

export function createVoice(config: CoreConfig, deps: VoiceDeps) {
  const enabled = config.assistant.enabled && config.voice?.enabled === true;
  let state: VoiceState = {
    enabled,
    assistantEnabled: config.assistant.enabled,
    muted: false,
    phase: enabled ? 'idle' : 'disabled',
    error: null,
    text: '',
    answer: null,
  };
  let active: { controller: AbortController; capture: AbortController; task: Promise<void> } | undefined;
  let closed = false;
  const live = createLiveHub(async () => state, null);
  function update(value: Partial<VoiceState>) {
    state = { ...state, ...value };
    void live.notify();
  }
  function resting(): Phase {
    return state.muted ? 'muted' : enabled ? 'idle' : 'disabled';
  }

  async function turn(text: string | undefined, ask: Ask, controller: AbortController, capture: AbortController) {
    let session: VoiceSession | undefined;
    const signal = controller.signal;
    let stage: NonNullable<VoiceState['error']> = text === undefined ? 'audio' : 'assistant';
    const deadline = setTimeout(() => controller.abort(), 120_000);
    deadline.unref();
    try {
      if (text === undefined) {
        if (!config.voice) throw new Error('Voice disabled');
        session = await deps.session(config.voice, signal);
        signal.throwIfAborted();
        const limit = setTimeout(() => capture.abort(), 30_000);
        limit.unref();
        let bytes = 0;
        try {
          for await (const pcm of deps.capture(config.voice.input, capture.signal)) {
            signal.throwIfAborted();
            bytes += pcm.byteLength;
            if (bytes > 16000 * 4 * 30) break;
            if (await session.accept(pcm)) break;
          }
        } finally {
          clearTimeout(limit);
          capture.abort();
        }
        signal.throwIfAborted();
        update({ phase: 'transcribing' });
        stage = 'speech';
        text = (await session.transcribe()).trim();
        if (!text || text.length > 300) throw new Error('Unusable transcript');
      }
      signal.throwIfAborted();
      update({ phase: 'thinking', text });
      stage = 'assistant';
      const answer = await ask(text, signal);
      // Completed side effects remain visible even if cancellation arrived during execution.
      update({ answer });
      signal.throwIfAborted();
      if (enabled && !state.muted) {
        stage = 'audio';
        if (!session && config.voice) session = await deps.session(config.voice, signal);
        if (!session) throw new Error('Voice disabled');
        update({ phase: 'speaking' });
        const audio = await session.synthesize(spokenAnswer(answer));
        signal.throwIfAborted();
        await deps.play(audio.samples, audio.sampleRate, signal);
      }
      update({ phase: resting() });
    } catch {
      update(signal.aborted ? { phase: resting() } : { phase: 'error', error: stage });
    } finally {
      clearTimeout(deadline);
      capture.abort();
      try {
        await session?.close();
      } catch {
        update({ phase: 'error', error: 'audio' });
      }
    }
  }
  function start(ask: Ask, text?: string) {
    if (closed || !config.assistant.enabled || (text === undefined && !enabled) || state.muted)
      throw new TRPCError({ code: 'PRECONDITION_FAILED' });
    if (active) throw new TRPCError({ code: 'CONFLICT' });
    const controller = new AbortController();
    const capture = new AbortController();
    controller.signal.addEventListener('abort', () => capture.abort(), { once: true });
    update({ phase: text === undefined ? 'capturing' : 'thinking', text: text ?? '', answer: null, error: null });
    const task = turn(text, ask, controller, capture).finally(() => {
      active = undefined;
    });
    active = { controller, capture, task };
    return state;
  }
  async function cancel() {
    active?.controller.abort();
    await active?.task;
    update({ phase: resting() });
    return state;
  }
  return {
    state: () => state,
    subscribe: (signal?: AbortSignal) => live.subscribe(signal),
    start,
    stop: () => {
      active?.capture.abort();
      return state;
    },
    cancel,
    mute: async (muted: boolean) => {
      update({ muted });
      await cancel();
      return state;
    },
    close: async () => {
      closed = true;
      await cancel();
    },
  };
}
