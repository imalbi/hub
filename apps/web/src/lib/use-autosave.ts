import { useEffect, useRef } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useDraft, type DraftStore } from './drafts.ts';

/**
 * A text that saves itself: after `delay` ms without typing, on `flush` (blur) and when the field goes away. The text
 * stays in `store` until `save` resolves, so a failed save loses nothing: resolve only once `saved` shows the new text.
 */
export function useAutosave({
  store,
  key,
  saved,
  save,
  onError,
  delay = 700,
}: {
  store: DraftStore<string>;
  key: string;
  saved: string;
  save: (text: string) => Promise<unknown>;
  onError: () => void;
  delay?: number;
}) {
  const draft = useDraft(store, key, saved);
  const { mutate } = useMutation({
    // The key keeps a save still out with its own text when the field moves to another record.
    mutationKey: ['autosave', key],
    // One save at a time, or a slow answer could put an older text over a newer one.
    scope: { id: `autosave:${key}` },
    // Offline it must fail and say so, not wait in silence.
    networkMode: 'always',
    mutationFn: (job: { text: string; save: (text: string) => Promise<unknown> }) => job.save(job.text),
    onSuccess: (_, { text }) => {
      if (store.get(key) === text) store.clear(key);
    },
    onError,
  });
  const waiting = useRef<{ timer: number; send: () => void } | null>(null);
  // Only what still waits is sent: trying a failed text again on the way out could recreate a removed record.
  const flush = () => {
    const last = waiting.current;
    if (!last) return;
    waiting.current = null;
    window.clearTimeout(last.timer);
    last.send();
  };
  const set = (text: string) => {
    draft.set(text);
    window.clearTimeout(waiting.current?.timer);
    const send = () => {
      waiting.current = null;
      mutate({ text, save });
    };
    waiting.current = { timer: window.setTimeout(send, delay), send };
  };
  useEffect(
    () => () => {
      const last = waiting.current;
      if (!last) return;
      window.clearTimeout(last.timer);
      last.send();
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- moving to another record sends what still waits.
    [key],
  );
  return { value: draft.value, set, flush };
}
