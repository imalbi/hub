import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { MicrophoneIcon, PencilSimpleIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { StatusDot } from '../components/status-dot.tsx';
import { Dialog } from '../components/ui/dialog.tsx';
import { Bone } from '../components/ui/loading-skeleton.tsx';
import { answerMayHaveWritten, refreshAfterAction } from '../lib/refresh-after-action.ts';
import { useConnectionLost, useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { AssistantText } from './assistant-markdown.ts';
import { stepStatusLabel } from './assistant-step.ts';
import { Input } from '../components/ui/input.tsx';

const outlineButton =
  'inline-flex min-h-touch items-center rounded-full border border-border px-md text-label text-foreground transition-colors hover:bg-muted disabled:opacity-50';
const primaryButton =
  'inline-flex min-h-touch items-center rounded-full bg-primary px-md text-label text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50';
const iconButton =
  'flex size-touch shrink-0 items-center justify-center rounded-full border border-border text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50';

// Matches the approved Board B waveform heights as percentages of h-xl.
const levelBars = [19, 31, 56, 81, 44, 94, 69, 38, 25, 63, 88, 50, 31, 75, 100, 56, 28, 44, 69, 38, 22, 31, 19, 16];

function shortQuestion(clarification: string) {
  const cut = clarification.indexOf('?');
  return cut >= 0 ? clarification.slice(0, cut + 1) : clarification;
}

export function DeskVoice({
  onOpenAssistant,
  renderTrigger,
}: {
  onOpenAssistant?: () => void;
  renderTrigger?: (api: { onClick: () => void; disabled: boolean }) => React.ReactNode;
} = {}) {
  const trpc = useTRPC();
  const cache = useQueryClient();
  const assistant = useQuery(trpc.assistant.state.queryOptions());
  const conversation = useQuery(
    trpc.assistant.conversation.queryOptions(undefined, { enabled: Boolean(assistant.data?.enabled) }),
  );
  const conversationId = conversation.data?.conversationId;
  // The microphone belongs to the PC: the Desk on the PC itself has it, a paired Desk only with "Può usare il PC".
  // No retry on mount: where the procedure is missing (a secondary's own Desk) a failed session would otherwise restart the gate's pending state.
  const session = useQuery(trpc.pairing.session.queryOptions(undefined, { retryOnMount: false }));
  const hasMicrophone = session.data?.kind === 'loopback' || (session.data?.kind === 'device' && session.data.pcAccess);
  const registryQuery = useQuery(
    trpc.registry.list.queryOptions(undefined, { enabled: Boolean(assistant.data?.enabled && hasMicrophone) }),
  );
  const live = useSubscription(trpc.voice.onState.subscriptionOptions(undefined, { enabled: hasMicrophone }));
  const state = live.data;
  const lost = useConnectionLost();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState({ source: '', text: '' });
  const [editing, setEditing] = useState(false);
  const [replyDraft, setReplyDraft] = useState({ question: '', text: '' });
  const editField = useRef<HTMLInputElement>(null);
  const source = state?.text ?? '';
  const text = draft.source === source ? draft.text : source;
  const start = useMutation(trpc.voice.start.mutationOptions());
  const submit = useMutation(trpc.voice.text.mutationOptions());
  const stop = useMutation(trpc.voice.stop.mutationOptions());
  const cancel = useMutation(trpc.voice.cancel.mutationOptions());
  const mute = useMutation(trpc.voice.mute.mutationOptions());
  const phase = state?.phase;
  const capturing = phase === 'capturing';
  const working = phase === 'transcribing' || phase === 'thinking' || phase === 'speaking';
  const busy = capturing || working;
  const muted = Boolean(state?.muted);
  const answer = !busy && !muted ? (state?.answer ?? null) : null;
  const options = answer?.options;
  const hasChoices = Boolean(answer?.clarification && options && options.length > 0);
  const hasFreeClarification = Boolean(answer?.clarification && (!options || options.length === 0));
  const hasError =
    !busy && Boolean(state?.error || start.isError || submit.isError || stop.isError || cancel.isError || mute.isError);
  const blocked = lost || !state || muted || busy || start.isPending || submit.isPending;
  const canListen = !blocked && state.enabled;
  const isEditing = editing && !busy;
  const clarificationText = answer?.clarification ?? '';
  const replyText = replyDraft.question === clarificationText ? replyDraft.text : '';

  useEffect(() => {
    if (isEditing) editField.current?.focus();
  }, [isEditing]);

  const onVoiceAnswer = useEffectEvent((voiceAnswer: NonNullable<typeof state>['answer']) => {
    if (!voiceAnswer) return;
    const registryByPath = new Map<string, { kind: string }>();
    for (const action of registryQuery.data ?? []) {
      registryByPath.set(action.path, action);
    }
    if (answerMayHaveWritten(voiceAnswer, registryByPath)) {
      void refreshAfterAction(cache);
    } else {
      void cache.invalidateQueries({ queryKey: trpc.assistant.conversation.queryKey() });
    }
  });

  useEffect(() => {
    if (state?.answer) onVoiceAnswer(state.answer);
  }, [state?.answer]);

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.repeat ||
        !event.ctrlKey ||
        !event.shiftKey ||
        event.altKey ||
        event.metaKey ||
        event.code !== 'Space'
      )
        return;
      if (!assistant.data?.enabled || document.querySelector('dialog[open]')) return;
      if (
        event.target instanceof Element &&
        event.target.closest('input,textarea,select,[contenteditable="true"],[role="textbox"]')
      )
        return;
      event.preventDefault();
      setOpen(true);
      setEditing(false);
      if (canListen) start.mutate(conversationId ? { conversationId } : {});
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  if (!assistant.data?.enabled || !hasMicrophone) return null;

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
      : hasChoices || hasFreeClarification
        ? m.voice_awaiting_choice()
        : labels[state.phase];

  const showLiveDot = !lost && Boolean(state) && (capturing || hasChoices || hasFreeClarification);

  const placeholder = muted
    ? m.voice_placeholder_muted()
    : !state?.enabled
      ? m.voice_placeholder_disabled()
      : state.error === 'speech'
        ? m.voice_placeholder_speech_error()
        : state.error === 'audio'
          ? m.voice_placeholder_audio_error()
          : m.voice_placeholder_ready();

  function clearErrors() {
    start.reset();
    submit.reset();
    stop.reset();
    cancel.reset();
    mute.reset();
  }

  function startVoice() {
    if (!canListen) return;
    clearErrors();
    setEditing(false);
    start.mutate(conversationId ? { conversationId } : {});
  }

  function submitText() {
    const value = text.trim();
    if (blocked || !value) return;
    clearErrors();
    setEditing(false);
    submit.mutate({ text: value, ...(conversationId ? { conversationId } : {}) });
  }

  function chooseOption(reply: string) {
    if (blocked || !answer?.clarification) return;
    const requestText = (source || text).trim();
    if (!requestText) return;
    clearErrors();
    setEditing(false);
    submit.mutate({
      text: requestText,
      ...(conversationId ? { conversationId } : {}),
      clarification: {
        question: answer.clarification,
        reply,
        historyId: answer.historyId,
      },
    });
  }

  function submitClarification() {
    const reply = replyText.trim();
    const requestText = (source || text).trim();
    if (blocked || !answer?.clarification || !reply || !requestText) return;
    clearErrors();
    setEditing(false);
    submit.mutate({
      text: requestText,
      ...(conversationId ? { conversationId } : {}),
      clarification: {
        question: answer.clarification,
        reply,
        historyId: answer.historyId,
      },
    });
  }

  function redoRequest() {
    setDraft({ source, text: '' });
    if (canListen) {
      clearErrors();
      setEditing(false);
      start.mutate(conversationId ? { conversationId } : {});
    } else {
      setEditing(true);
    }
  }

  function changeOpen(value: boolean) {
    setOpen(value);
    if (!value) {
      setEditing(false);
      cancel.mutate();
    }
  }

  const showSteps =
    Boolean(answer && !hasChoices && !hasFreeClarification) &&
    Boolean(answer?.steps.length && (!answer.text || answer.steps.some((step) => step.status !== 'done')));

  function openVoice() {
    setOpen(true);
    setEditing(false);
    if (canListen) start.mutate(conversationId ? { conversationId } : {});
  }

  return (
    <>
      {renderTrigger ? (
        renderTrigger({ onClick: openVoice, disabled: !canListen && blocked })
      ) : (
        <button
          type="button"
          aria-label={m.voice_title()}
          title={m.voice_shortcut()}
          className="flex size-touch items-center justify-center rounded-full text-muted-foreground hover:text-foreground focus-visible:outline focus-visible:outline-accent"
          onClick={openVoice}
        >
          <MicrophoneIcon className="size-icon-lg" aria-hidden />
        </button>
      )}
      <Dialog
        open={open}
        onOpenChange={changeOpen}
        title={m.voice_title()}
        description={m.voice_hint()}
        closeLabel={m.voice_close()}
        size="md"
      >
        <div className="flex flex-col gap-md">
          <div className="flex items-center justify-between gap-sm">
            <output className="flex items-center gap-xs text-body text-foreground">
              {showLiveDot && <StatusDot tone="success" size="md" />}
              {statusLabel}
            </output>
            <button
              type="button"
              aria-pressed={muted}
              disabled={lost || !state || mute.isPending}
              onClick={() => {
                clearErrors();
                mute.mutate({ muted: !muted });
              }}
              className={`inline-flex min-h-touch items-center rounded-full border border-border px-md text-label transition-colors disabled:opacity-50 ${
                muted ? 'bg-surface text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {m.voice_mute()}
            </button>
          </div>

          {capturing && (
            <>
              <div className="flex h-xl items-center gap-2xs" aria-hidden="true" data-voice-levels="">
                {levelBars.map((height, index) => (
                  <span key={index} className="w-2xs rounded-full bg-primary" style={{ height: `${height}%` }} />
                ))}
              </div>
              <div className="flex items-center justify-between gap-sm">
                <button
                  type="button"
                  className={outlineButton}
                  disabled={lost || cancel.isPending}
                  onClick={() => cancel.mutate()}
                >
                  {m.voice_cancel()}
                </button>
                <button
                  type="button"
                  className={primaryButton}
                  disabled={lost || stop.isPending}
                  onClick={() => stop.mutate()}
                >
                  {m.voice_stop()}
                </button>
              </div>
            </>
          )}

          {working && (
            <>
              <div className="flex flex-col gap-xs" aria-hidden="true" data-voice-skeleton="">
                <Bone className="block h-md w-2/3 rounded-md" />
                <Bone className="block h-md w-5/12 rounded-md" />
              </div>
              <div className="flex justify-start">
                <button
                  type="button"
                  className={outlineButton}
                  disabled={lost || cancel.isPending}
                  onClick={() => cancel.mutate()}
                >
                  {m.voice_cancel()}
                </button>
              </div>
            </>
          )}

          {!busy && (
            <>
              <div className="flex flex-col gap-2xs">
                {isEditing ? (
                  <label htmlFor="voice-understood" className="text-caption text-muted-foreground">
                    {m.voice_understood()}
                  </label>
                ) : (
                  <span className="text-caption text-muted-foreground">{m.voice_understood()}</span>
                )}
                <div className="flex items-center gap-xs rounded-md border border-border bg-surface p-xs pl-md">
                  {isEditing ? (
                    // raw-field: borderless, inside the box it shares with the edit buttons
                    <input
                      ref={editField}
                      id="voice-understood"
                      type="text"
                      value={text}
                      maxLength={300}
                      placeholder={placeholder}
                      onChange={(event) => setDraft({ source, text: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          submitText();
                        } else if (event.key === 'Escape') {
                          event.preventDefault();
                          event.stopPropagation();
                          setEditing(false);
                        }
                      }}
                      className="min-h-touch min-w-0 flex-1 bg-transparent text-body text-foreground placeholder:text-muted-foreground focus:outline-none"
                    />
                  ) : (
                    <button
                      type="button"
                      aria-label={`${m.voice_understood()}: ${text || placeholder}`}
                      onClick={() => setEditing(true)}
                      className={`min-w-0 flex-1 text-left text-body break-words ${
                        text ? 'text-foreground' : 'text-muted-foreground'
                      }`}
                    >
                      {text || placeholder}
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={m.voice_edit()}
                    aria-pressed={isEditing}
                    className={iconButton}
                    onClick={() => setEditing((current) => !current)}
                  >
                    <PencilSimpleIcon className="size-icon" aria-hidden />
                  </button>
                  <button
                    type="button"
                    aria-label={m.voice_speak_again()}
                    disabled={!canListen}
                    className={iconButton}
                    onClick={startVoice}
                  >
                    <MicrophoneIcon className="size-icon" aria-hidden />
                  </button>
                </div>
              </div>

              {hasChoices && answer?.clarification && options && (
                <div className="flex flex-col gap-xs">
                  <span className="text-caption text-muted-foreground">{shortQuestion(answer.clarification)}</span>
                  {options.map((option, index) => (
                    <button
                      key={`${option.reply}-${index}`}
                      type="button"
                      disabled={blocked}
                      onClick={() => chooseOption(option.reply)}
                      className="flex min-h-touch w-full items-center justify-between gap-md rounded-md border border-border px-md py-xs text-left transition-colors hover:bg-muted disabled:opacity-50"
                    >
                      <span className="min-w-0 truncate text-body text-foreground">{option.label}</span>
                      {option.detail && (
                        <>
                          {' '}
                          <span className="shrink-0 text-label text-muted-foreground">{option.detail}</span>
                        </>
                      )}
                    </button>
                  ))}
                </div>
              )}

              {hasFreeClarification && answer?.clarification && (
                <form
                  className="flex flex-col gap-xs"
                  onSubmit={(event) => {
                    event.preventDefault();
                    submitClarification();
                  }}
                >
                  <label htmlFor="voice-clarification-reply" className="text-caption text-muted-foreground">
                    {answer.clarification}
                  </label>
                  <div className="flex items-center gap-xs">
                    <Input
                      id="voice-clarification-reply"
                      type="text"
                      value={replyText}
                      maxLength={300}
                      onChange={(event) => setReplyDraft({ question: clarificationText, text: event.target.value })}
                      className="min-w-0 flex-1"
                    />
                    <button type="submit" className={primaryButton} disabled={blocked || !replyText.trim()}>
                      {m.assistant_continue()}
                    </button>
                  </div>
                </form>
              )}

              {answer && !hasChoices && !hasFreeClarification && (showSteps || answer.text) && (
                <div className="flex flex-col gap-xs">
                  {showSteps &&
                    answer.steps.map((step, index) => (
                      <p key={`${step.path}-${index}`} className="text-body text-foreground">
                        {step.label} · {stepStatusLabel(step)}
                      </p>
                    ))}
                  {answer.text && <AssistantText text={answer.text} className="text-body text-foreground" />}
                </div>
              )}

              {answer && !hasChoices && onOpenAssistant && (
                <div className="flex justify-start">
                  <button
                    type="button"
                    className={outlineButton}
                    onClick={() => {
                      changeOpen(false);
                      onOpenAssistant();
                    }}
                  >
                    {m.assistant_open()}
                  </button>
                </div>
              )}

              {hasError && (
                <p role="alert" className="text-label text-muted-foreground">
                  {state?.error === 'speech'
                    ? m.voice_speech_error()
                    : state?.error === 'assistant'
                      ? m.voice_assistant_error()
                      : m.voice_audio_error()}
                </p>
              )}

              <div className="flex items-center justify-between gap-sm">
                {muted ? (
                  <>
                    <button
                      type="button"
                      className={outlineButton}
                      disabled={lost || mute.isPending}
                      onClick={() => {
                        clearErrors();
                        mute.mutate({ muted: false });
                      }}
                    >
                      {m.voice_unmute()}
                    </button>
                    <button
                      type="button"
                      className={primaryButton}
                      disabled={blocked || !text.trim()}
                      onClick={submitText}
                    >
                      {m.voice_send()}
                    </button>
                  </>
                ) : hasChoices ? (
                  <>
                    <button type="button" className={outlineButton} disabled={blocked} onClick={redoRequest}>
                      {m.voice_not_what_i_said()}
                    </button>
                    <button
                      type="button"
                      className={primaryButton}
                      disabled={blocked || !text.trim()}
                      onClick={submitText}
                    >
                      {m.voice_resend()}
                    </button>
                  </>
                ) : hasError ? (
                  <>
                    <button type="button" className={outlineButton} disabled={!canListen} onClick={startVoice}>
                      {m.voice_retry_voice()}
                    </button>
                    <button
                      type="button"
                      className={primaryButton}
                      disabled={blocked || !text.trim()}
                      onClick={submitText}
                    >
                      {m.voice_send()}
                    </button>
                  </>
                ) : answer ? (
                  <>
                    <button type="button" className={outlineButton} disabled={!canListen} onClick={startVoice}>
                      {m.voice_retry_voice()}
                    </button>
                    <button
                      type="button"
                      className={primaryButton}
                      disabled={blocked || !text.trim()}
                      onClick={submitText}
                    >
                      {m.voice_resend()}
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" className={primaryButton} disabled={!canListen} onClick={startVoice}>
                      {m.voice_start()}
                    </button>
                    <button
                      type="button"
                      className={outlineButton}
                      disabled={blocked || !text.trim()}
                      onClick={submitText}
                    >
                      {m.voice_send()}
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </Dialog>
    </>
  );
}
