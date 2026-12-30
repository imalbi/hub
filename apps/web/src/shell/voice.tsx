import { useEffect, useEffectEvent, useRef, type Ref } from 'react';
import { CircleNotchIcon, MicrophoneIcon, MicrophoneSlashIcon, SquareIcon, XIcon } from '@phosphor-icons/react';
import { useHotkey } from '@tanstack/react-hotkeys';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { StatusDot } from '../components/status-dot.tsx';
import { Button, IconButton } from '../components/ui/button.tsx';
import { useInteractionReducedMotion } from '../components/ui/ui-interaction-motion.ts';
import { answerMayHaveWritten, refreshAfterAction } from '../lib/refresh-after-action.ts';
import { shortcutGroups } from '../lib/shortcut-groups.ts';
import { useConnectionLost, useTRPC } from '../lib/trpc.ts';
import { isDialogOpen, isTypingTarget } from '../lib/typing-target.ts';
import { m } from '../paraglide/messages.js';
import { useOptionalAssistantState } from './assistant-state.tsx';
import { stepStatusLabel } from './assistant-step.ts';
import type { AssistantAnswer } from './chat-parts.tsx';
import {
  DESK_LEVEL_BAR_COUNT,
  formatVoiceTime,
  MAX_VOICE_CLIP_MS,
  VOICE_MAX_BAR_PX,
  VOICE_MIN_BAR_PX,
  VoiceMeter,
} from './voice-meter.tsx';

const DONE_FOLD_MS = 8_000;
const LEVEL_SAMPLE_MS = 100;
const LEVEL_REDUCED_SAMPLE_MS = 250;

function shortQuestion(clarification: string) {
  const cut = clarification.indexOf('?');
  return cut >= 0 ? clarification.slice(0, cut + 1) : clarification;
}

function answerSummary(answer: AssistantAnswer) {
  const text = answer.text?.trim().replace(/\s+/g, ' ');
  if (text) return text;
  const first = answer.steps[0];
  if (first) return `${first.label} · ${stepStatusLabel(first)}`;
  return answer.clarification?.trim().replace(/\s+/g, ' ') || m.voice_idle();
}

function resetMeterBars(container: HTMLSpanElement | null) {
  if (!container) return;
  for (const child of container.children) {
    if (child instanceof HTMLElement) {
      child.style.height = `${VOICE_MIN_BAR_PX}px`;
    }
  }
}

export interface DeskVoiceController {
  enabled: boolean;
  busy: boolean;
  capturing: boolean;
  transcribing: boolean;
  thinking: boolean;
  speaking: boolean;
  muted: boolean;
  lost: boolean;
  canListen: boolean;
  hasChoices: boolean;
  hasError: boolean;
  errorMessage: string;
  source: string;
  statusLabel: string;
  summary: string;
  choiceQuestion: string;
  answer: AssistantAnswer | null;
  level: number;
  reducedMotion: boolean;
  stopPending: boolean;
  cancelPending: boolean;
  mutePending: boolean;
  start: () => void;
  stop: () => void;
  cancelTurn: () => void;
  dismiss: () => void;
  mute: () => void;
  unmute: () => void;
  correct: () => void;
  write: () => void;
  openAssistant: () => void;
}

export function useDeskVoice({
  open,
  onOpen,
  onClose,
  onOpenAssistant,
}: {
  open: boolean;
  onOpen: () => void;
  onClose: (restoreFocus: boolean) => void;
  onOpenAssistant?: () => void;
}): DeskVoiceController {
  const trpc = useTRPC();
  const cache = useQueryClient();
  const assistantState = useOptionalAssistantState();
  const reducedMotion = useInteractionReducedMotion();
  const assistant = useQuery(trpc.assistant.state.queryOptions());
  const conversation = useQuery(
    trpc.assistant.conversation.queryOptions(undefined, { enabled: Boolean(assistant.data?.enabled) }),
  );
  const conversationId = conversation.data?.conversationId;
  // The microphone belongs to the PC: the Desk on the PC itself has it, a paired Desk only with "Può usare il PC".
  // No retry on mount: where the procedure is missing (a secondary's own Desk) a failed session would otherwise restart the gate's pending state.
  const session = useQuery(trpc.pairing.session.queryOptions(undefined, { retryOnMount: false }));
  const hasMicrophone = session.data?.kind === 'loopback' || (session.data?.kind === 'device' && session.data.pcAccess);
  const enabled = Boolean(assistant.data?.enabled && hasMicrophone);
  const registryQuery = useQuery(trpc.registry.list.queryOptions(undefined, { enabled }));
  const live = useSubscription(trpc.voice.onState.subscriptionOptions(undefined, { enabled: hasMicrophone }));
  const state = live.data;
  const lost = useConnectionLost();

  const startMutation = useMutation(trpc.voice.start.mutationOptions({ meta: { inlineError: true } }));
  const stopMutation = useMutation(trpc.voice.stop.mutationOptions({ meta: { inlineError: true } }));
  const cancelMutation = useMutation(trpc.voice.cancel.mutationOptions({ meta: { inlineError: true } }));
  const muteMutation = useMutation(trpc.voice.mute.mutationOptions({ meta: { inlineError: true } }));

  const phase = state?.phase;
  const capturing = phase === 'capturing';
  const transcribing = phase === 'transcribing';
  const thinking = phase === 'thinking';
  const speaking = phase === 'speaking';
  const working = transcribing || thinking || speaking;
  const busy = capturing || working;
  const muted = Boolean(state?.muted);
  const source = state?.text ?? '';
  const answer = !muted && !capturing && !transcribing && !thinking ? (state?.answer ?? null) : null;
  const options = answer?.options;
  const hasChoices = Boolean(!speaking && answer?.clarification && options && options.length > 0);
  const hasError =
    !busy &&
    Boolean(
      state?.error || startMutation.isError || stopMutation.isError || cancelMutation.isError || muteMutation.isError,
    );
  const blocked = lost || !state || muted || busy || startMutation.isPending;
  const canListen = !blocked && state.enabled;
  const isDone = open && !busy && !muted && !hasError && Boolean(answer) && !hasChoices;

  const prevPhaseRef = useRef<string | undefined>(undefined);
  const seenAnswerRef = useRef<AssistantAnswer | null | undefined>(undefined);
  const sawTurnRef = useRef(false);

  const openFromWake = useEffectEvent(() => {
    sawTurnRef.current = true;
    onOpen();
  });

  useEffect(() => {
    const previous = prevPhaseRef.current;
    prevPhaseRef.current = phase;
    if (phase === 'capturing' && previous !== 'capturing') {
      openFromWake();
    }
  }, [phase]);

  const onVoiceAnswer = useEffectEvent((voiceAnswer: AssistantAnswer | null) => {
    if (!voiceAnswer || seenAnswerRef.current === voiceAnswer) return;
    const isLive = open || sawTurnRef.current;
    seenAnswerRef.current = voiceAnswer;
    assistantState?.recordAnswerExtras(voiceAnswer);
    const registryByPath = new Map<string, { kind: string }>();
    for (const action of registryQuery.data ?? []) {
      registryByPath.set(action.path, action);
    }
    if (answerMayHaveWritten(voiceAnswer, registryByPath)) {
      void refreshAfterAction(cache);
    } else {
      void cache.invalidateQueries({ queryKey: trpc.assistant.conversation.queryKey() });
    }
    if (isLive && voiceAnswer.clarification && voiceAnswer.options && voiceAnswer.options.length > 0) {
      onOpenAssistant?.();
    }
  });

  useEffect(() => {
    if (state?.answer) onVoiceAnswer(state.answer);
  }, [state?.answer]);

  const autoFold = useEffectEvent(() => {
    onClose(false);
  });

  useEffect(() => {
    if (!isDone) return undefined;
    const timer = setTimeout(autoFold, DONE_FOLD_MS);
    return () => clearTimeout(timer);
  }, [isDone]);

  function clearErrors() {
    startMutation.reset();
    stopMutation.reset();
    cancelMutation.reset();
    muteMutation.reset();
  }

  function start() {
    onOpen();
    if (!canListen) return;
    sawTurnRef.current = true;
    clearErrors();
    startMutation.mutate(conversationId ? { conversationId } : {});
  }

  function stop() {
    if (!capturing || lost || stopMutation.isPending) return;
    stopMutation.mutate();
  }

  function cancelTurn() {
    clearErrors();
    cancelMutation.mutate();
  }

  function dismiss() {
    clearErrors();
    if (busy) cancelMutation.mutate();
    onClose(true);
  }

  function mute() {
    if (lost || !state || muteMutation.isPending) return;
    clearErrors();
    muteMutation.mutate({ muted: true });
    onClose(false);
  }

  function unmute() {
    if (lost || muteMutation.isPending) return;
    clearErrors();
    muteMutation.mutate({ muted: false });
  }

  function openAssistantView() {
    onClose(false);
    onOpenAssistant?.();
  }

  function correct() {
    clearErrors();
    cancelMutation.mutate();
    onClose(false);
    if (assistantState) assistantState.openWithDraft(source);
    else onOpenAssistant?.();
  }

  function write() {
    clearErrors();
    onClose(false);
    if (assistantState) assistantState.openWithDraft(source || undefined);
    else onOpenAssistant?.();
  }

  useHotkey(
    'Control+Shift+Space',
    (event) => {
      if (event.repeat || isDialogOpen() || isTypingTarget(event.target)) return;
      event.preventDefault();
      if (capturing) {
        onOpen();
        stop();
        return;
      }
      start();
    },
    {
      enabled,
      meta: { name: m.voice_shortcut_name(), group: shortcutGroups.everywhere() },
    },
  );

  const labels = {
    disabled: m.voice_disabled(),
    idle: m.voice_idle(),
    capturing: m.voice_capturing(),
    transcribing: m.voice_transcribing(),
    thinking: m.voice_thinking(),
    speaking: m.voice_speaking(),
    muted: m.voice_muted(),
    error: m.voice_error(),
  };

  const statusLabel = lost
    ? m.connection_lost()
    : !state
      ? m.action_pending()
      : hasChoices
        ? m.voice_awaiting_choice()
        : labels[state.phase];

  const errorMessage =
    state?.error === 'speech'
      ? m.voice_speech_error()
      : state?.error === 'audio'
        ? m.voice_audio_error()
        : m.voice_assistant_error();

  const summary = answer ? answerSummary(answer) : statusLabel;
  const choiceQuestion = answer?.clarification ? shortQuestion(answer.clarification) : '';

  return {
    enabled,
    busy,
    capturing,
    transcribing,
    thinking,
    speaking,
    muted,
    lost,
    canListen,
    hasChoices,
    hasError,
    errorMessage,
    source,
    statusLabel,
    summary,
    choiceQuestion,
    answer,
    level: state?.level ?? 0,
    reducedMotion,
    stopPending: stopMutation.isPending,
    cancelPending: cancelMutation.isPending,
    mutePending: muteMutation.isPending,
    start,
    stop,
    cancelTurn,
    dismiss,
    mute,
    unmute,
    correct,
    write,
    openAssistant: openAssistantView,
  };
}

export function DeskVoiceTrigger({
  voice,
  open,
  triggerRef,
}: {
  voice: DeskVoiceController;
  open: boolean;
  triggerRef?: Ref<HTMLButtonElement>;
}) {
  if (!voice.enabled) return null;
  const title = voice.muted ? m.voice_muted() : m.voice_shortcut();
  // An open microphone is never hidden: the button stays lit when another dock item covers the bar.
  const active = open || voice.capturing;
  return (
    <IconButton
      ref={triggerRef}
      variant={active ? 'primary' : 'ghost'}
      label={m.voice_title()}
      title={title}
      aria-pressed={active}
      className={open ? 'w-ball!' : undefined}
      onClick={voice.start}
    >
      {voice.muted ? (
        <MicrophoneSlashIcon className="size-icon-lg" aria-hidden />
      ) : (
        <MicrophoneIcon className="size-icon-lg" aria-hidden />
      )}
    </IconButton>
  );
}

export function DeskVoiceBar({ voice }: { voice: DeskVoiceController }) {
  const levelsRef = useRef<HTMLSpanElement | null>(null);
  const progressRef = useRef<HTMLSpanElement | null>(null);
  const clockRef = useRef<HTMLSpanElement | null>(null);
  const levelRef = useRef(0);
  const reducedMotionRef = useRef(voice.reducedMotion);

  useEffect(() => {
    levelRef.current = voice.level;
  }, [voice.level]);

  useEffect(() => {
    reducedMotionRef.current = voice.reducedMotion;
  }, [voice.reducedMotion]);

  useEffect(() => {
    if (!voice.capturing) return undefined;
    const startedAt = performance.now();
    let lastSecond = -1;
    let lastSampleAt = -Infinity;
    let frame = 0;

    resetMeterBars(levelsRef.current);
    if (progressRef.current) progressRef.current.style.transform = 'scaleX(0)';
    if (clockRef.current) clockRef.current.textContent = '0:00';

    function drawFrame() {
      const now = performance.now();
      const elapsed = Math.max(0, now - startedAt);
      const second = Math.floor(elapsed / 1000);
      if (clockRef.current && second !== lastSecond) {
        lastSecond = second;
        clockRef.current.textContent = formatVoiceTime(elapsed);
      }
      if (progressRef.current) {
        progressRef.current.style.transform = `scaleX(${Math.min(1, elapsed / MAX_VOICE_CLIP_MS)})`;
      }
      const sampleGap = reducedMotionRef.current ? LEVEL_REDUCED_SAMPLE_MS : LEVEL_SAMPLE_MS;
      const container = levelsRef.current;
      if (container && now - lastSampleAt >= sampleGap) {
        lastSampleAt = now;
        const height = Math.max(
          VOICE_MIN_BAR_PX,
          Math.round(Math.min(1, Math.max(0, levelRef.current)) * VOICE_MAX_BAR_PX),
        );
        if (reducedMotionRef.current) {
          const last = container.lastElementChild;
          if (last instanceof HTMLElement) {
            last.style.height = `${height}px`;
          }
        } else {
          const first = container.firstElementChild;
          if (first instanceof HTMLElement) {
            first.style.height = `${height}px`;
            container.append(first);
          }
        }
      }
      frame = requestAnimationFrame(drawFrame);
    }

    frame = requestAnimationFrame(drawFrame);
    return () => cancelAnimationFrame(frame);
  }, [voice.capturing]);

  const spinnerClass = voice.reducedMotion
    ? 'size-icon shrink-0 text-muted-foreground'
    : 'size-icon shrink-0 animate-spin text-muted-foreground';

  return (
    <div data-voice-bar className="flex min-w-0 flex-1 items-center gap-sm">
      <IconButton
        label={m.voice_dismiss()}
        title={m.voice_dismiss()}
        className="text-muted-foreground hover:text-foreground"
        onClick={voice.dismiss}
      >
        <XIcon aria-hidden className="size-icon" />
      </IconButton>

      {voice.capturing ? (
        <>
          <StatusDot tone="success" size="sm" />
          <output className="shrink-0 text-label text-foreground">{m.voice_capturing()}</output>
          <VoiceMeter
            barCount={DESK_LEVEL_BAR_COUNT}
            bindLevels={(node) => {
              levelsRef.current = node;
            }}
            bindProgress={(node) => {
              progressRef.current = node;
            }}
            bindClock={(node) => {
              clockRef.current = node;
            }}
          />
          <IconButton
            label={m.voice_mute()}
            title={m.voice_mute()}
            disabled={voice.lost || voice.mutePending}
            className="text-muted-foreground hover:text-foreground"
            onClick={voice.mute}
          >
            <MicrophoneSlashIcon aria-hidden className="size-icon" />
          </IconButton>
          <IconButton
            variant="primary"
            label={m.voice_stop()}
            title={m.voice_stop()}
            disabled={voice.lost || voice.stopPending}
            onClick={voice.stop}
          >
            <SquareIcon aria-hidden weight="fill" className="size-icon-sm" />
          </IconButton>
        </>
      ) : voice.transcribing ? (
        <>
          <CircleNotchIcon aria-hidden className={spinnerClass} />
          <output className="min-w-0 flex-1 truncate text-label text-muted-foreground">{m.voice_transcribing()}</output>
        </>
      ) : voice.thinking ? (
        <>
          <CircleNotchIcon aria-hidden className={spinnerClass} />
          <div className="min-w-0 flex-1">
            <p className="line-clamp-2 text-label text-foreground">{voice.source}</p>
            <output className="block truncate text-caption text-muted-foreground">{m.voice_thinking()}</output>
          </div>
          <Button variant="outline" onClick={voice.correct}>
            {m.voice_correct()}
          </Button>
        </>
      ) : voice.speaking ? (
        <>
          <StatusDot tone="success" size="sm" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-label text-foreground">{voice.summary}</p>
            <output className="block truncate text-caption text-muted-foreground">{m.voice_speaking()}</output>
          </div>
          <Button variant="outline" disabled={voice.lost || voice.cancelPending} onClick={voice.cancelTurn}>
            {m.voice_cancel()}
          </Button>
          <Button variant="outline" onClick={voice.openAssistant}>
            {m.assistant_open()}
          </Button>
        </>
      ) : voice.muted ? (
        <>
          <div className="min-w-0 flex-1">
            <output className="block truncate text-label text-foreground">{m.voice_muted()}</output>
            <p className="truncate text-caption text-muted-foreground">{m.voice_muted_hint()}</p>
          </div>
          <Button variant="primary" disabled={voice.lost || voice.mutePending} onClick={voice.unmute}>
            {m.voice_unmute()}
          </Button>
        </>
      ) : voice.hasError ? (
        <>
          <div className="min-w-0 flex-1">
            <p role="alert" className="truncate text-label text-foreground">
              {voice.errorMessage}
            </p>
            <p className="truncate text-caption text-muted-foreground">{m.voice_error()}</p>
          </div>
          <Button variant="outline" onClick={voice.write}>
            {m.voice_write()}
          </Button>
          <Button variant="primary" disabled={!voice.canListen} onClick={voice.start}>
            {m.voice_retry_voice()}
          </Button>
        </>
      ) : voice.hasChoices ? (
        <>
          <StatusDot tone="success" size="sm" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-label text-foreground">{voice.choiceQuestion}</p>
            <output className="block truncate text-caption text-muted-foreground">{m.voice_awaiting_choice()}</output>
          </div>
          <Button variant="outline" disabled={!voice.canListen} onClick={voice.start}>
            {m.voice_speak_again()}
          </Button>
          <Button variant="primary" onClick={voice.openAssistant}>
            {m.assistant_open()}
          </Button>
        </>
      ) : voice.answer ? (
        <>
          <div className="min-w-0 flex-1">
            <p className="truncate text-label text-foreground">{voice.summary}</p>
            <p className="truncate text-caption text-muted-foreground">{voice.source}</p>
          </div>
          <Button variant="outline" disabled={!voice.canListen} onClick={voice.start}>
            {m.voice_speak_again()}
          </Button>
          <Button variant="outline" onClick={voice.openAssistant}>
            {m.assistant_open()}
          </Button>
        </>
      ) : (
        <>
          <div className="min-w-0 flex-1">
            <output className="block truncate text-label text-foreground">{voice.statusLabel}</output>
          </div>
          {voice.canListen && (
            <Button variant="primary" onClick={voice.start}>
              {m.voice_speak_again()}
            </Button>
          )}
        </>
      )}
    </div>
  );
}
