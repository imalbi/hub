import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTRPCClient } from '../lib/trpc.ts';
import { formatPeerError } from '../lib/peer-error.ts';
import { m } from '../paraglide/messages.js';

type Answer = Awaited<ReturnType<ReturnType<typeof useTRPCClient>['assistant']['ask']['mutate']>>;

export function PaletteAssistant({
  initial,
  text,
  conversationId,
  onOpenAssistant,
}: {
  initial: Answer;
  text: string;
  conversationId?: string;
  onOpenAssistant?: () => void;
}) {
  const client = useTRPCClient();
  const cache = useQueryClient();
  const [answer, setAnswer] = useState(initial);
  const [reply, setReply] = useState('');
  const [status, setStatus] = useState<'idle' | 'pending' | 'failed' | 'cancelled'>('idle');
  const [error, setError] = useState<unknown>(null);
  const request = useRef<AbortController | null>(null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
    return () => request.current?.abort();
  }, []);
  async function submit() {
    if (!answer.clarification || !reply.trim() || status === 'pending') return;
    const controller = new AbortController();
    request.current = controller;
    setStatus('pending');
    setError(null);
    try {
      const result = await client.assistant.ask.mutate(
        {
          text,
          ...(conversationId ? { conversationId } : {}),
          clarification: { question: answer.clarification, reply: reply.trim(), historyId: answer.historyId },
        },
        { signal: controller.signal },
      );
      if (!controller.signal.aborted) {
        setAnswer(result);
        setStatus('idle');
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err);
        setStatus('failed');
      }
    } finally {
      void cache.invalidateQueries();
    }
  }
  return (
    <div className="flex flex-col gap-md">
      {answer.steps.map((step, index) => (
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
      {answer.text && <p className="text-body">{answer.text}</p>}
      {answer.cloud && <p className="text-label text-muted-foreground">{m.assistant_cloud_note()}</p>}
      {answer.clarification && status !== 'cancelled' && (
        <form
          className="flex flex-col gap-sm"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <p className="text-body" id="assistant-question">
            {answer.clarification}
          </p>
          <label className="flex flex-col gap-xs text-label">
            {m.assistant_reply()}
            <input
              ref={field}
              aria-describedby="assistant-question"
              value={reply}
              onChange={(event) => setReply(event.target.value)}
              maxLength={300}
              required
              disabled={status === 'pending'}
              className="min-h-touch rounded-md border border-border bg-background px-sm text-body"
            />
          </label>
          <button
            type="submit"
            disabled={!reply.trim() || status === 'pending'}
            className="min-h-touch rounded-full bg-primary px-md text-label text-primary-foreground disabled:opacity-60"
          >
            {status === 'pending' ? m.action_pending() : m.assistant_continue()}
          </button>
        </form>
      )}
      {status === 'pending' && (
        <button
          type="button"
          className="min-h-touch rounded-full border border-border px-md text-label"
          onClick={() => {
            request.current?.abort();
            setStatus('cancelled');
          }}
        >
          {m.assistant_cancel()}
        </button>
      )}
      {onOpenAssistant && (
        <div className="flex justify-start">
          <button
            type="button"
            className="min-h-touch rounded-full border border-border px-md text-label text-foreground transition-colors hover:bg-muted"
            onClick={onOpenAssistant}
          >
            {m.assistant_open()}
          </button>
        </div>
      )}
      <output className="text-caption text-muted-foreground">
        {status === 'failed'
          ? formatPeerError(error, m.pc_off(), m.palette_error())
          : status === 'cancelled'
            ? m.assistant_cancelled()
            : ''}
      </output>
    </div>
  );
}
