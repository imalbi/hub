import { TRPCError } from '@trpc/server';
import type { AssistantAnswer } from './assistant.ts';
import type { AssistantTurn, createAssistantHistory } from './assistant-history.ts';
import type { CoreConfig } from './config-schema.ts';
import { createLiveHub } from './live.ts';
import { MAX_VOICE_CLIP_SECONDS, type VoiceClipMimeType } from './voice-clip.ts';

export type VoiceConfig = NonNullable<CoreConfig['voice']>;
export type VoiceSession = {
  accept: (pcm: Uint8Array, onLevel?: (level: number) => void) => Promise<boolean>;
  transcribe: () => Promise<string>;
  synthesize: (text: string) => Promise<{ samples: Float32Array; sampleRate: number }>;
  close: () => Promise<void>;
};
export type VoiceDeps = {
  session: (config: VoiceConfig, signal: AbortSignal) => Promise<VoiceSession>;
  wake?: (config: VoiceConfig, signal: AbortSignal) => Promise<Pick<VoiceSession, 'accept' | 'close'>>;
  capture: (source: string, signal: AbortSignal, continuous?: boolean) => AsyncIterable<Uint8Array>;
  decodeClip?: (clip: Uint8Array, mimeType: VoiceClipMimeType, signal: AbortSignal) => AsyncIterable<Uint8Array>;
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
  level: number;
};
type Ask = (
  text: string,
  signal: AbortSignal,
  turn?: AssistantTurn,
  conversationId?: string | null,
) => Promise<AssistantAnswer>;

// The voice worker takes 400 characters at most.
const maxSpoken = 400;
// Cap level notifications at about 10 updates per second.
const LEVEL_INTERVAL_MS = 100;
const moreOnScreen = ' Il resto è sullo schermo.';

// Read the answer aloud, after what did not go through; never a step's raw result.
export function spokenAnswer(answer: AssistantAnswer) {
  const statuses = {
    done: 'eseguito',
    'awaiting confirmation': 'richiede conferma sullo schermo',
    refused: 'rifiutato',
    failed: 'non riuscito',
    skipped: 'non eseguito',
  };
  const reply = (answer.text ?? answer.clarification ?? '').trim();
  const spoken = [
    ...answer.steps
      .filter((step) => !reply || step.status !== 'done')
      .slice(0, 3)
      .map((step) => `${step.label.slice(0, 80)}: ${statuses[step.status]}.`),
    // A line break is a pause on screen: give the voice a full stop there.
    reply.replace(/([^\s.,:;!?])\s*\n\s*/g, '$1. ').replace(/\s+/g, ' '),
  ]
    .filter(Boolean)
    .join(' ');
  if (!spoken) return 'Leggi la risposta sullo schermo.';
  if (spoken.length <= maxSpoken) return spoken;
  const head = spoken.slice(0, maxSpoken - moreOnScreen.length);
  const end = Math.max(...['. ', '! ', '? '].map((mark) => head.lastIndexOf(mark)));
  return `${end > 0 ? head.slice(0, end + 1) : head}${moreOnScreen}`;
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
    level: 0,
  };
  let active: { controller: AbortController; capture: AbortController; task: Promise<void> } | undefined;
  let closed = false;
  let wakeAsk: Ask | undefined;
  let wake: { controller: AbortController; task: Promise<void> } | undefined;
  let transcribingClip = false;
  let lastLevelAt = 0;
  const live = createLiveHub(async () => state, null);
  function update(value: Partial<VoiceState>) {
    const nextPhase = value.phase ?? state.phase;
    if (value.phase === 'capturing') lastLevelAt = 0;
    const level = value.level !== undefined ? value.level : nextPhase === 'capturing' ? state.level : 0;
    state = { ...state, ...value, level: nextPhase === 'capturing' ? level : 0 };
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
    const typed = text !== undefined;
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
            if (
              await session.accept(pcm, (raw) => {
                if (!Number.isFinite(raw) || state.phase !== 'capturing' || capture.signal.aborted) return;
                const now = Date.now();
                if (now - lastLevelAt < LEVEL_INTERVAL_MS) return;
                lastLevelAt = now;
                update({ level: Math.round(Math.max(0, Math.min(1, raw)) * 1000) / 1000 });
              })
            )
              break;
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
      // Whoever types reads the answer on screen; only a spoken question gets a voice back.
      if (!typed && session && !state.muted) {
        stage = 'audio';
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
    update({
      phase: text === undefined ? 'capturing' : 'thinking',
      text: text ?? '',
      answer: null,
      error: null,
      level: 0,
    });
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
  async function transcribeClip(clip: Uint8Array, mimeType: VoiceClipMimeType, signal?: AbortSignal): Promise<string> {
    if (closed || !config.voice?.enabled || !deps.decodeClip) {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Voice transcription unavailable' });
    }
    if (transcribingClip) {
      throw new TRPCError({ code: 'CONFLICT', message: 'Transcription already in progress' });
    }
    transcribingClip = true;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const deadline = setTimeout(() => controller.abort(), 30_000);
    deadline.unref();
    let session: VoiceSession | undefined;
    let stage: 'decode' | 'speech' = 'decode';
    try {
      controller.signal.throwIfAborted();
      session = await deps.session(config.voice, controller.signal);
      controller.signal.throwIfAborted();
      let bytes = 0;
      const maxPcmBytes = 16000 * 4 * MAX_VOICE_CLIP_SECONDS;
      for await (const pcm of deps.decodeClip(clip, mimeType, controller.signal)) {
        controller.signal.throwIfAborted();
        const remaining = maxPcmBytes - bytes;
        if (remaining <= 0) break;
        const slice = pcm.byteLength > remaining ? pcm.subarray(0, remaining) : pcm;
        bytes += slice.byteLength;
        await session.accept(slice);
        if (bytes >= maxPcmBytes) break;
      }
      if (bytes === 0) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid audio clip' });
      }
      controller.signal.throwIfAborted();
      stage = 'speech';
      const text = (await session.transcribe()).trim().slice(0, 300).trim();
      if (!text) {
        throw new TRPCError({ code: 'UNPROCESSABLE_CONTENT', message: 'No speech detected' });
      }
      return text;
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      if (controller.signal.aborted) {
        throw new TRPCError({ code: 'CLIENT_CLOSED_REQUEST', message: 'Transcription cancelled' });
      }
      if (stage === 'decode') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid audio clip' });
      }
      throw new TRPCError({ code: 'UNPROCESSABLE_CONTENT', message: 'No speech detected' });
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      try {
        await session?.close();
      } catch {
        // Ignore worker close error after transcription completes or fails.
      }
      transcribingClip = false;
    }
  }
  return {
    state: () => state,
    subscribe: (signal?: AbortSignal) => live.subscribe(signal),
    start,
    listen,
    transcribeClip,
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
