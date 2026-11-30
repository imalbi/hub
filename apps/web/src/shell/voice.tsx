import { useEffect, useState } from 'react';
import { MicrophoneIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { Dialog } from '../components/ui/dialog.tsx';
import { useConnectionLost, useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';

const button = 'min-h-touch rounded-full border border-border px-md text-label disabled:opacity-50';

export function DeskVoice() {
  const trpc = useTRPC();
  const cache = useQueryClient();
  const assistant = useQuery(trpc.assistant.state.queryOptions());
  const live = useSubscription(trpc.voice.onState.subscriptionOptions());
  const state = live.data;
  const lost = useConnectionLost();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState({ source: '', text: '' });
  const source = state?.text ?? '';
  const text = draft.source === source ? draft.text : source;
  const start = useMutation(trpc.voice.start.mutationOptions());
  const submit = useMutation(trpc.voice.text.mutationOptions());
  const stop = useMutation(trpc.voice.stop.mutationOptions());
  const cancel = useMutation(trpc.voice.cancel.mutationOptions());
  const mute = useMutation(trpc.voice.mute.mutationOptions());
  const busy = state && ['capturing', 'transcribing', 'thinking', 'speaking'].includes(state.phase);
  const blocked = lost || !state || state.muted || busy || start.isPending || submit.isPending;
  useEffect(() => {
    if (state?.answer) void cache.invalidateQueries();
  }, [state?.answer, cache]);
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
      if (!blocked && state.enabled) start.mutate({});
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  if (!assistant.data?.enabled) return null;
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
  function changeOpen(value: boolean) {
    setOpen(value);
    if (!value) cancel.mutate();
  }
  return (
    <>
      <button
        type="button"
        aria-label={m.voice_title()}
        title={m.voice_shortcut()}
        className="flex size-touch items-center justify-center rounded-full text-muted-foreground hover:text-foreground focus-visible:outline focus-visible:outline-accent"
        onClick={() => {
          setOpen(true);
          if (!blocked && state.enabled) start.mutate({});
        }}
      >
        <MicrophoneIcon className="size-icon-lg" aria-hidden />
      </button>
      <Dialog
        open={open}
        onOpenChange={changeOpen}
        title={m.voice_title()}
        description={m.voice_hint()}
        closeLabel={m.voice_close()}
        size="md"
      >
        <div className="flex flex-col gap-md">
          <output className="text-body">
            {lost ? m.connection_lost() : state ? labels[state.phase] : m.action_pending()}
          </output>
          {(state?.error || start.isError || submit.isError || stop.isError || cancel.isError || mute.isError) && (
            <p role="alert" className="text-label text-muted-foreground">
              {state?.error === 'speech'
                ? m.voice_speech_error()
                : state?.error === 'assistant'
                  ? m.voice_assistant_error()
                  : m.voice_audio_error()}
            </p>
          )}
          <div className="flex flex-wrap gap-sm">
            <button
              type="button"
              className={button}
              disabled={blocked || !state?.enabled}
              onClick={() => start.mutate({})}
            >
              {m.voice_start()}
            </button>
            <button
              type="button"
              className={button}
              disabled={lost || state?.phase !== 'capturing'}
              onClick={() => stop.mutate()}
            >
              {m.voice_stop()}
            </button>
            <button type="button" className={button} disabled={lost || !busy} onClick={() => cancel.mutate()}>
              {m.voice_cancel()}
            </button>
            <button
              type="button"
              className={button}
              aria-pressed={state?.muted ?? false}
              disabled={lost || !state || mute.isPending}
              onClick={() => mute.mutate({ muted: !state?.muted })}
            >
              {m.voice_mute()}
            </button>
          </div>
          <form
            className="flex flex-col gap-sm"
            onSubmit={(event) => {
              event.preventDefault();
              if (!blocked && text.trim()) submit.mutate({ text: text.trim() });
            }}
          >
            <label htmlFor="voice-text" className="text-label">
              {m.voice_text()}
            </label>
            <textarea
              id="voice-text"
              value={text}
              maxLength={300}
              rows={3}
              onChange={(event) => setDraft({ source, text: event.target.value })}
              className="min-h-touch rounded-md border border-border bg-background p-sm text-body"
            />
            <button type="submit" className={button} disabled={blocked || !text.trim()}>
              {m.voice_send()}
            </button>
          </form>
          {state?.answer && (
            <div className="flex flex-col gap-sm">
              {state.answer.steps.map((step, index) => (
                <p key={`${step.path}-${index}`} className="text-body">
                  {step.label} ·{' '}
                  {step.status === 'done'
                    ? m.assistant_done()
                    : step.status === 'awaiting confirmation'
                      ? m.assistant_confirm()
                      : step.status === 'refused'
                        ? m.assistant_refused()
                        : step.status === 'skipped'
                          ? m.assistant_skipped()
                          : m.assistant_failed()}
                </p>
              ))}
              {state.answer.text && <p className="text-body">{state.answer.text}</p>}
              {state.answer.clarification && <p className="text-body">{state.answer.clarification}</p>}
            </div>
          )}
        </div>
      </Dialog>
    </>
  );
}
