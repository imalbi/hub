import { TRPCError } from '@trpc/server';
import type { AssistantAnswer } from './assistant.ts';
import type { AssistantTurn, createAssistantHistory } from './assistant-history.ts';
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
  wake?: (config: VoiceConfig, signal: AbortSignal) => Promise<Pick<VoiceSession, 'accept' | 'close'>>;
  capture: (source: string, signal: AbortSignal, continuous?: boolean) => AsyncIterable<Uint8Array>;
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
type Ask = (
  text: string,
  signal: AbortSignal,
  turn?: AssistantTurn,
  conversationId?: string | null,
) => Promise<AssistantAnswer>;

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

export function createVoice(
  config: CoreConfig,
  deps: VoiceDeps,
  history?: ReturnType<typeof createAssistantHistory>,
  skipHistory?: () => boolean,
) {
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
  let wakeAsk: Ask | undefined;
  let wake: { controller: AbortController; task: Promise<void> } | undefined;
  const live = createLiveHub(async () => state, null);
  function update(value: Partial<VoiceState>) {
    state = { ...state, ...value };
    void live.notify();
  }
  function resting(): Phase {
    return state.muted ? 'muted' : enabled ? 'idle' : 'disabled';
  }

  function listen(ask: Ask) {
    wakeAsk = ask;
    if (closed || !enabled || !config.voice?.wake?.enabled || state.muted || active || wake) return;
    const controller = new AbortController();
    const task = detect(controller).then((hit) => {
      wake = undefined;
      if (hit && !closed && !controller.signal.aborted && !state.muted && !active) start(ask);
    });
    wake = { controller, task };
  }
  async function detect(controller: AbortController) {
    let session: Pick<VoiceSession, 'accept' | 'close'> | undefined;
    let hit = false;
    try {
      if (!config.voice || !deps.wake) throw new Error('Wake detector unavailable');
      session = await deps.wake(config.voice, controller.signal);
      controller.signal.throwIfAborted();
      for await (const pcm of deps.capture(config.voice.input, controller.signal, true)) {
        controller.signal.throwIfAborted();
        if (pcm.byteLength > 65536) throw new Error('Wake frame too large');
        if (await session.accept(pcm)) {
          hit = true;
          break;
        }
      }
      if (!hit) controller.signal.throwIfAborted();
      if (!hit) throw new Error('Wake capture ended');
    } catch {
      if (!controller.signal.aborted) update({ phase: 'error', error: 'audio' });
    } finally {
      try {
        await session?.close();
      } catch {
        hit = false;
        if (!controller.signal.aborted) update({ phase: 'error', error: 'audio' });
      }
    }
    return hit;
  }

  async function turn(
    text: string | undefined,
    ask: Ask,
    controller: AbortController,
    capture: AbortController,
    previousWake?: Promise<void>,
    resumeHistory?: boolean,
    conversationId?: string,
  ) {
    const resolvedConversationId = skipHistory?.()
      ? null
      : (conversationId ?? history?.currentConversationId() ?? null);
    const record =
      resumeHistory || skipHistory?.()
        ? undefined
        : history?.begin(text === undefined ? 'voice' : 'text', text ?? null, resolvedConversationId);
    let stopStage = text === undefined ? record?.time('captureMs') : undefined;
    let session: VoiceSession | undefined;
    const signal = controller.signal;
    let stage: NonNullable<VoiceState['error']> = text === undefined ? 'audio' : 'assistant';
    const deadline = setTimeout(() => controller.abort(), 120_000);
    deadline.unref();
    try {
      // Close the detector and its PipeWire child before another turn owns the microphone.
      await previousWake;
      signal.throwIfAborted();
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
        stopStage?.();
        stopStage = record?.time('transcriptionMs');
        stage = 'speech';
        text = (await session.transcribe()).trim();
        if (!text || text.length > 300) throw new Error('Unusable transcript');
        record?.update({ request: text });
      }
      stopStage?.();
      stopStage = undefined;
      signal.throwIfAborted();
      update({ phase: 'thinking', text });
      stage = 'assistant';
      const answer = await ask(text, signal, record, resolvedConversationId);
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
      record?.update({
        status: signal.aborted
          ? 'cancelled'
          : stage === 'audio'
            ? 'audio_failed'
            : stage === 'speech'
              ? 'recognition_failed'
              : 'action_failed',
      });
      update(signal.aborted ? { phase: resting() } : { phase: 'error', error: stage });
    } finally {
      stopStage?.();
      clearTimeout(deadline);
      capture.abort();
      try {
        await session?.close();
      } catch {
        record?.update({ status: 'audio_failed' });
        update({ phase: 'error', error: 'audio' });
      }
      record?.finish();
    }
  }
  function start(ask: Ask, text?: string, resumeHistory?: boolean, conversationId?: string) {
    if (closed || !config.assistant.enabled || (text === undefined && !enabled) || state.muted)
      throw new TRPCError({ code: 'PRECONDITION_FAILED' });
    if (active) throw new TRPCError({ code: 'CONFLICT' });
    const controller = new AbortController();
    const capture = new AbortController();
    const previousWake = wake;
    previousWake?.controller.abort();
    controller.signal.addEventListener('abort', () => capture.abort(), { once: true });
    update({ phase: text === undefined ? 'capturing' : 'thinking', text: text ?? '', answer: null, error: null });
    const task = turn(text, ask, controller, capture, previousWake?.task, resumeHistory, conversationId).finally(() => {
      active = undefined;
      if (wakeAsk) listen(wakeAsk);
    });
    active = { controller, capture, task };
    return state;
  }
  async function cancel() {
    const previousWake = wake;
    previousWake?.controller.abort();
    active?.controller.abort();
    await Promise.all([active?.task, previousWake?.task]);
    update({ phase: resting() });
    if (wakeAsk) listen(wakeAsk);
    return state;
  }
  return {
    state: () => state,
    subscribe: (signal?: AbortSignal) => live.subscribe(signal),
    start,
    listen,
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
