import { ArrowSquareOutIcon, CheckIcon } from '@phosphor-icons/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Button } from '../components/ui/button.tsx';
import { BUTTON_BASE, BUTTON_SIZES, BUTTON_VARIANTS, type ButtonVariant } from '../components/ui/button-styles.ts';
import { INTERACTION_FOCUS, INTERACTION_PRESS } from '../components/ui/ui-interaction-motion.ts';
import { refreshAfterAction } from '../lib/refresh-after-action.ts';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import type { InboxItem } from './inbox-view.tsx';

// A reply that opens a link is an anchor, so it takes the house button classes by hand.
export function linkPill(variant: ButtonVariant) {
  return `gap-xs no-underline ${BUTTON_BASE} ${BUTTON_SIZES.compact} ${BUTTON_VARIANTS[variant]} ${INTERACTION_PRESS} ${INTERACTION_FOCUS} inbox-pill`;
}

export function safeExternalLink(url: string | null | undefined): string | null {
  if (!url) return null;
  if (url.startsWith('/') && !url.startsWith('//')) return url;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export type InboxRepliesProps = {
  item: InboxItem;
  writerLabel?: string;
  onReplyStart?: (itemId: number) => void;
  onReplyError?: (itemId: number) => void;
  onUndone?: (itemId: number) => void;
  onStatus?: (message: string) => void;
  onFocusFallback?: () => void;
};

/** Shared reply pills, outcome line, undo button and error state for inbox thread cards and list rows. */
export function InboxReplies({
  item,
  writerLabel,
  onReplyStart,
  onReplyError,
  onUndone,
  onStatus,
  onFocusFallback,
}: InboxRepliesProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [replyingIndex, setReplyingIndex] = useState<number | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const prevOutcomeRef = useRef<string | null>(item.outcome);
  const keyboardActionRef = useRef(false);

  const replyMutation = useMutation(
    trpc.inbox.reply.mutationOptions({
      meta: { inlineError: true },
      onSuccess: () => {
        void refreshAfterAction(queryClient);
      },
    }),
  );

  const undoMutation = useMutation(
    trpc.inbox.undo.mutationOptions({
      meta: { inlineError: true },
      onSuccess: () => {
        void refreshAfterAction(queryClient);
      },
    }),
  );

  useEffect(() => {
    if (prevOutcomeRef.current === item.outcome) return;
    prevOutcomeRef.current = item.outcome;
    if (!keyboardActionRef.current) return;
    keyboardActionRef.current = false;
    const target = containerRef.current?.querySelector<HTMLElement>('button:not(:disabled), a[href]');
    if (target) target.focus();
    else onFocusFallback?.();
  }, [item.outcome, onFocusFallback]);

  function handleReply(replyIndex: number) {
    setReplyingIndex(replyIndex);
    setError(null);
    onReplyStart?.(item.id);
    replyMutation.mutate(
      { id: item.id, replyIndex },
      {
        onSuccess: (updated) => {
          if (updated?.outcome && writerLabel) onStatus?.(`${writerLabel}: ${updated.outcome}`);
        },
        onSettled: () => setReplyingIndex((curr) => (curr === replyIndex ? null : curr)),
        onError: () => {
          keyboardActionRef.current = false;
          setError(m.inbox_reply_error());
          onReplyError?.(item.id);
        },
      },
    );
  }

  function handleUndo() {
    setUndoing(true);
    setError(null);
    undoMutation.mutate(
      { id: item.id },
      {
        onSuccess: () => {
          onUndone?.(item.id);
          onStatus?.(m.inbox_undone());
        },
        onSettled: () => setUndoing(false),
        onError: () => {
          keyboardActionRef.current = false;
          setError(m.inbox_undo_error());
        },
      },
    );
  }

  if (item.outcome === null && (!item.replies || item.replies.length === 0)) {
    return null;
  }

  return (
    <div ref={containerRef} className="flex w-full flex-col gap-xs">
      {item.outcome !== null ? (
        <div className="inbox-done-row">
          <span className="inbox-done">
            <CheckIcon size={14} aria-hidden="true" />
            <span>{item.outcome}</span>
          </span>
          {item.undo ? (
            <Button
              variant="secondary"
              size="compact"
              className="inbox-pill"
              disabled={undoing}
              onClick={(event) => {
                keyboardActionRef.current = event.detail === 0;
                handleUndo();
              }}
            >
              {m.inbox_undo()}
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="inbox-rp">
          {item.replies?.map((reply, idx) => {
            const url = safeExternalLink(reply.link);
            const variant = reply.primary ? 'primary' : 'secondary';
            if (url) {
              return (
                <a
                  key={`${item.id}-reply-${idx}-${reply.label}`}
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={linkPill(variant)}
                  onClick={(event) => {
                    if (!reply.action || replyingIndex === idx) return;
                    keyboardActionRef.current = event.detail === 0;
                    handleReply(idx);
                  }}
                >
                  <span>{reply.label}</span>
                  <ArrowSquareOutIcon size={13} aria-hidden="true" />
                </a>
              );
            }
            return (
              <Button
                key={`${item.id}-reply-${idx}-${reply.label}`}
                variant={variant}
                size="compact"
                className="inbox-pill"
                disabled={!reply.action || replyingIndex === idx}
                onClick={(event) => {
                  keyboardActionRef.current = event.detail === 0;
                  handleReply(idx);
                }}
              >
                {reply.label}
              </Button>
            );
          })}
        </div>
      )}
      {error ? (
        <p role="alert" className="m-0 text-caption text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}
