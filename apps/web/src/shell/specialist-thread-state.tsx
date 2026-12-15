import { useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { formatPeerError } from '../lib/peer-error.ts';
import { useTRPC, useTRPCClient } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';

export type SpecialistPendingState = {
  busy: boolean;
  submittedPrompt: string | null;
  streamedText: string;
  error: string | null;
};

type SpecialistAskHandle = {
  unsubscribe: () => void;
};

export type SpecialistThreadContextValue = {
  getState: (writer: string) => SpecialistPendingState;
  ask: (writer: string, text: string, conversationId?: string) => void;
  stop: (writer: string) => void;
  clearError: (writer: string) => void;
};

const IDLE_STATE: SpecialistPendingState = {
  busy: false,
  submittedPrompt: null,
  streamedText: '',
  error: null,
};

const SpecialistThreadContext = createContext<SpecialistThreadContextValue | null>(null);

function createRequestId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `sp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Shares per-specialist streaming assistant state across the Inbox thread view and the Phone composer pill. */
export function SpecialistThreadProvider({ children }: { children: ReactNode }) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const [byWriter, setByWriter] = useState<Record<string, SpecialistPendingState>>({});
  const subsRef = useRef<Map<string, SpecialistAskHandle>>(new Map());
  const runIdRef = useRef<Map<string, number>>(new Map());

  function setWriterState(writer: string, updater: (prev: SpecialistPendingState) => SpecialistPendingState) {
    setByWriter((prev) => ({
      ...prev,
      [writer]: updater(prev[writer] ?? IDLE_STATE),
    }));
  }

  function stop(writer: string) {
    const sub = subsRef.current.get(writer);
    if (sub) {
      subsRef.current.delete(writer);
      sub.unsubscribe();
    }
    runIdRef.current.set(writer, (runIdRef.current.get(writer) ?? 0) + 1);
    setWriterState(writer, () => IDLE_STATE);
    void queryClient.invalidateQueries({ queryKey: trpc.assistant.thread.queryKey({ writer }) });
  }

  function clearError(writer: string) {
    setWriterState(writer, (prev) => ({ ...prev, error: null }));
  }

  function ask(writer: string, rawText: string, conversationId?: string) {
    const text = rawText.trim();
    if (!text) return;
    if (byWriter[writer]?.busy) return;

    const requestId = createRequestId();
    const token = (runIdRef.current.get(writer) ?? 0) + 1;
    runIdRef.current.set(writer, token);

    setWriterState(writer, () => ({
      busy: true,
      submittedPrompt: text,
      streamedText: '',
      error: null,
    }));

    let settled = false;
    const isStale = () => runIdRef.current.get(writer) !== token;

    const finalize = (errorMessage: string | null) => {
      subsRef.current.delete(writer);
      if (isStale()) return;
      void queryClient.invalidateQueries({ queryKey: trpc.assistant.thread.queryKey({ writer }) }).finally(() => {
        if (isStale()) return;
        setWriterState(writer, () => ({
          busy: false,
          submittedPrompt: null,
          streamedText: '',
          error: errorMessage,
        }));
      });
    };

    const sub = client.assistant.askStream.subscribe(
      {
        requestId,
        text,
        specialist: writer,
        ...(conversationId ? { conversationId } : {}),
      },
      {
        onData(event) {
          if (isStale()) return;
          if (event.type === 'chunk') {
            setWriterState(writer, (prev) => ({ ...prev, streamedText: prev.streamedText + event.text }));
            return;
          }
          settled = true;
          finalize(null);
        },
        onError(err) {
          if (isStale()) return;
          settled = true;
          finalize(formatPeerError(err, m.pc_off(), m.chat_error_generic()));
        },
        onComplete() {
          if (isStale() || settled) return;
          settled = true;
          finalize(null);
        },
      },
    );

    subsRef.current.set(writer, sub);
  }

  const value: SpecialistThreadContextValue = {
    getState: (writer) => byWriter[writer] ?? IDLE_STATE,
    ask,
    stop,
    clearError,
  };

  return <SpecialistThreadContext value={value}>{children}</SpecialistThreadContext>;
}

/** Reads the specialist thread controller when mounted inside `SpecialistThreadProvider`. */
export function useSpecialistThread(): SpecialistThreadContextValue {
  const ctx = useContext(SpecialistThreadContext);
  if (!ctx) {
    return {
      getState: () => IDLE_STATE,
      ask: () => {},
      stop: () => {},
      clearError: () => {},
    };
  }
  return ctx;
}
