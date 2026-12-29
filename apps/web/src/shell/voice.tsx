import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { MicrophoneIcon, PencilSimpleIcon } from '@phosphor-icons/react';
import { useHotkey } from '@tanstack/react-hotkeys';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { StatusDot } from '../components/status-dot.tsx';
import { Dialog } from '../components/ui/dialog.tsx';
import { Bone } from '../components/ui/loading-skeleton.tsx';
import { answerMayHaveWritten, refreshAfterAction } from '../lib/refresh-after-action.ts';
import { useConnectionLost, useTRPC } from '../lib/trpc.ts';
import { isDialogOpen, isTypingTarget } from '../lib/typing-target.ts';
import { shortcutGroups } from '../lib/shortcut-groups.ts';
import { m } from '../paraglide/messages.js';
import { AssistantText } from './assistant-markdown.ts';
import { stepStatusLabel } from './assistant-step.ts';
import { Input } from '../components/ui/input.tsx';
import { Button, IconButton } from '../components/ui/button.tsx';
import { TogglePills } from '../components/ui/toggle-pills.tsx';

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
  const start = useMutation(trpc.voice.start.mutationOptions({ meta: { inlineError: true } }));
  const submit = useMutation(trpc.voice.text.mutationOptions({ meta: { inlineError: true } }));
  const stop = useMutation(trpc.voice.stop.mutationOptions({ meta: { inlineError: true } }));
  const cancel = useMutation(trpc.voice.cancel.mutationOptions({ meta: { inlineError: true } }));
  const mute = useMutation(trpc.voice.mute.mutationOptions({ meta: { inlineError: true } }));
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

  useHotkey(
    'Control+Shift+Space',
    (event) => {
      if (event.repeat || isDialogOpen() || isTypingTarget(event.target)) return;
      event.preventDefault();
      setOpen(true);
      setEditing(false);
      if (canListen) start.mutate(conversationId ? { conversationId } : {});
    },
    {
      enabled: Boolean(assistant.data?.enabled && hasMicrophone),
      meta: { name: m.voice_shortcut_name(), group: shortcutGroups.everywhere() },
    },
  );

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
        <IconButton label={m.voice_title()} title={m.voice_shortcut()} onClick={openVoice}>
          <MicrophoneIcon className="size-icon-lg" aria-hidden />
        </IconButton>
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
            <TogglePills
              label={m.voice_mute()}
              options={[{ id: 'muted', label: m.voice_mute() }]}
              value={muted ? ['muted'] : []}
              disabled={lost || !state || mute.isPending}
              onValueChange={(next) => {
                clearErrors();
                mute.mutate({ muted: next.length > 0 });
              }}
            />
          </div>

          {capturing && (
            <>
              <div className="flex h-xl items-center gap-2xs" aria-hidden="true" data-voice-levels="">
                {levelBars.map((height, index) => (
                  <span key={index} className="w-2xs rounded-full bg-primary" style={{ height: `${height}%` }} />
                ))}
              </div>
              <div className="flex items-center justify-between gap-sm">
                <Button variant="outline" disabled={lost || cancel.isPending} onClick={() => cancel.mutate()}>
                  {m.voice_cancel()}
                </Button>
                <Button disabled={lost || stop.isPending} onClick={() => stop.mutate()}>
                  {m.voice_stop()}
                </Button>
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
                <Button variant="outline" disabled={lost || cancel.isPending} onClick={() => cancel.mutate()}>
                  {m.voice_cancel()}
                </Button>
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
                  <IconButton
                    label={m.voice_edit()}
                    aria-pressed={isEditing}
                    variant="outline"
                    className="text-muted-foreground! hover:text-foreground!"
                    onClick={() => setEditing((current) => !current)}
                  >
                    <PencilSimpleIcon className="size-icon" aria-hidden />
                  </IconButton>
                  <IconButton
                    label={m.voice_speak_again()}
                    disabled={!canListen}
                    variant="outline"
                    className="text-muted-foreground! hover:text-foreground!"
                    onClick={startVoice}
                  >
                    <MicrophoneIcon className="size-icon" aria-hidden />
                  </IconButton>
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
                    <Button type="submit" disabled={blocked || !replyText.trim()}>
                      {m.assistant_continue()}
                    </Button>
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
                  <Button
                    variant="outline"
                    onClick={() => {
                      changeOpen(false);
                      onOpenAssistant();
                    }}
                  >
                    {m.assistant_open()}
                  </Button>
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
                    <Button
                      variant="outline"
                      disabled={lost || mute.isPending}
                      onClick={() => {
                        clearErrors();
                        mute.mutate({ muted: false });
                      }}
                    >
                      {m.voice_unmute()}
                    </Button>
                    <Button disabled={blocked || !text.trim()} onClick={submitText}>
                      {m.voice_send()}
                    </Button>
                  </>
                ) : hasChoices ? (
                  <>
                    <Button variant="outline" disabled={blocked} onClick={redoRequest}>
                      {m.voice_not_what_i_said()}
                    </Button>
                    <Button disabled={blocked || !text.trim()} onClick={submitText}>
                      {m.voice_resend()}
                    </Button>
                  </>
                ) : hasError ? (
                  <>
                    <Button variant="outline" disabled={!canListen} onClick={startVoice}>
                      {m.voice_retry_voice()}
                    </Button>
                    <Button disabled={blocked || !text.trim()} onClick={submitText}>
                      {m.voice_send()}
                    </Button>
                  </>
                ) : answer ? (
                  <>
                    <Button variant="outline" disabled={!canListen} onClick={startVoice}>
                      {m.voice_retry_voice()}
                    </Button>
                    <Button disabled={blocked || !text.trim()} onClick={submitText}>
                      {m.voice_resend()}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button disabled={!canListen} onClick={startVoice}>
                      {m.voice_start()}
                    </Button>
                    <Button variant="outline" disabled={blocked || !text.trim()} onClick={submitText}>
                      {m.voice_send()}
                    </Button>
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
