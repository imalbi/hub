import { useEffect, useRef, useState } from 'react';
import { CircleNotchIcon, MicrophoneIcon, MicrophoneSlashIcon, SquareIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { IconButton } from '../components/ui/button.tsx';
import { toast } from '../components/ui/toast-stack.tsx';
import { useInteractionReducedMotion } from '../components/ui/ui-interaction-motion.ts';
import { isPeerOfflineError } from '../lib/peer-error.ts';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';

type AudioClipMime = 'audio/webm' | 'audio/mp4' | 'audio/ogg' | 'audio/wav';
type VoicePhase = 'idle' | 'recording' | 'transcribing';

const MAX_VOICE_CLIP_BYTES = 512 * 1024;
const MAX_VOICE_CLIP_MS = 30_000;
const MIN_VOICE_CLIP_BYTES = 16;

const RECORDER_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/ogg;codecs=opus',
  'audio/ogg',
] as const;

function pickRecorderMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  return RECORDER_MIME_CANDIDATES.find((candidate) => MediaRecorder.isTypeSupported(candidate));
}

function normalizeAudioMime(raw: string): AudioClipMime | null {
  const base = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base === 'audio/webm' || base === 'audio/mp4' || base === 'audio/ogg' || base === 'audio/wav') {
    return base;
  }
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

function stopMediaStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

function resolveRecorderErrorMessage(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
      return m.phone_voice_denied();
    }
    if (error.name === 'NotFoundError' || error.name === 'NotReadableError') {
      return m.phone_voice_unavailable();
    }
  }
  return m.phone_voice_error();
}

function resolveUploadErrorMessage(error: unknown): string {
  if (isPeerOfflineError(error)) {
    return m.phone_voice_pc_off();
  }
  if (error instanceof TRPCClientError) {
    const data: unknown = error.data;
    if (typeof data === 'object' && data !== null && 'code' in data && data.code === 'PAYLOAD_TOO_LARGE') {
      return m.phone_voice_too_large();
    }
  }
  return m.phone_voice_error();
}

interface RecordingHandles {
  recorder: MediaRecorder | null;
  stream: MediaStream | null;
  timer: ReturnType<typeof setTimeout> | null;
  events: AbortController | null;
}

function releaseRecordingHandles(handles: RecordingHandles): void {
  if (handles.timer !== null) {
    clearTimeout(handles.timer);
    handles.timer = null;
  }
  if (handles.events) {
    handles.events.abort();
    handles.events = null;
  }
  stopMediaStream(handles.stream);
  handles.stream = null;
  handles.recorder = null;
}

export function PhoneVoiceButton({
  pcOffline,
  disabled,
  onTranscript,
  onActiveChange,
}: {
  pcOffline: boolean;
  disabled?: boolean;
  onTranscript: (text: string) => void;
  /** True while it records or writes down: the button must stay on screen until it is done. */
  onActiveChange?: (active: boolean) => void;
}) {
  const trpc = useTRPC();
  const transcribe = useMutation(trpc.voice.transcribeClip.mutationOptions());
  const reducedMotion = useInteractionReducedMotion();
  const [phase, setPhase] = useState<VoicePhase>('idle');

  const mountedRef = useRef(true);
  const handlesRef = useRef<RecordingHandles>({
    recorder: null,
    stream: null,
    timer: null,
    events: null,
  });

  useEffect(() => {
    mountedRef.current = true;
    const handles = handlesRef.current;
    return () => {
      mountedRef.current = false;
      const recorder = handles.recorder;
      releaseRecordingHandles(handles);
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // Ignore teardown errors when unmounting mid-recording.
        }
      }
    };
  }, []);

  async function uploadClip(blob: Blob, durationMs: number, fallbackMime: string) {
    if (!mountedRef.current) return;
    const mimeType = normalizeAudioMime(blob.type || fallbackMime);
    if (!mimeType) {
      setPhase('idle');
      toast.error(m.phone_voice_error());
      return;
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (!mountedRef.current) return;
    if (bytes.byteLength < MIN_VOICE_CLIP_BYTES) {
      setPhase('idle');
      toast.error(m.phone_voice_empty());
      return;
    }
    if (bytes.byteLength > MAX_VOICE_CLIP_BYTES) {
      setPhase('idle');
      toast.error(m.phone_voice_too_large());
      return;
    }

    setPhase('transcribing');
    try {
      const result = await transcribe.mutateAsync({
        audioBase64: bytesToBase64(bytes),
        mimeType,
        durationMs: Math.min(MAX_VOICE_CLIP_MS, Math.max(100, Math.round(durationMs))),
      });
      if (!mountedRef.current) return;
      const cleaned = result.text.trim();
      if (!cleaned) {
        toast.error(m.phone_voice_empty());
        return;
      }
      onTranscript(cleaned);
    } catch (error) {
      if (mountedRef.current) {
        toast.error(resolveUploadErrorMessage(error));
      }
    } finally {
      if (mountedRef.current) {
        setPhase('idle');
      }
    }
  }

  async function startRecording() {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function' ||
      typeof MediaRecorder === 'undefined'
    ) {
      toast.error(m.phone_voice_unavailable());
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      if (mountedRef.current) {
        toast.error(resolveRecorderErrorMessage(error));
      }
      return;
    }

    if (!mountedRef.current) {
      stopMediaStream(stream);
      return;
    }

    const chosenMime = pickRecorderMime();
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, chosenMime ? { mimeType: chosenMime } : undefined);
    } catch {
      stopMediaStream(stream);
      toast.error(m.phone_voice_unavailable());
      return;
    }

    const events = new AbortController();
    handlesRef.current = { recorder, stream, timer: null, events };

    const chunks: Blob[] = [];
    let totalBytes = 0;
    let oversized = false;
    const startedAt = performance.now();

    recorder.addEventListener(
      'dataavailable',
      (event) => {
        if (!event.data || event.data.size <= 0) return;
        totalBytes += event.data.size;
        if (totalBytes > MAX_VOICE_CLIP_BYTES) {
          oversized = true;
          if (recorder.state !== 'inactive') {
            recorder.stop();
          }
          return;
        }
        chunks.push(event.data);
      },
      { signal: events.signal },
    );

    recorder.addEventListener(
      'error',
      () => {
        releaseRecordingHandles(handlesRef.current);
        if (mountedRef.current) {
          setPhase('idle');
          toast.error(m.phone_voice_error());
        }
      },
      { signal: events.signal, once: true },
    );

    recorder.addEventListener(
      'stop',
      () => {
        const elapsedMs = performance.now() - startedAt;
        const effectiveMime = recorder.mimeType || chosenMime || 'audio/webm';
        releaseRecordingHandles(handlesRef.current);
        if (!mountedRef.current) return;
        if (oversized) {
          setPhase('idle');
          toast.error(m.phone_voice_too_large());
          return;
        }
        const blob = new Blob(chunks, { type: effectiveMime });
        void uploadClip(blob, elapsedMs, effectiveMime);
      },
      { signal: events.signal, once: true },
    );

    handlesRef.current.timer = setTimeout(() => {
      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
    }, MAX_VOICE_CLIP_MS);

    setPhase('recording');
    recorder.start(250);
  }

  function handleClick() {
    if (phase === 'recording') {
      const recorder = handlesRef.current.recorder;
      if (recorder && recorder.state !== 'inactive') {
        recorder.stop();
      }
      return;
    }
    if (phase === 'idle') {
      void startRecording();
    }
  }

  const active = phase !== 'idle';
  useEffect(() => onActiveChange?.(active), [active, onActiveChange]);

  if (pcOffline) {
    return (
      <IconButton
        disabled
        label={m.phone_voice_pc_off_label()}
        title={m.phone_voice_pc_off_label()}
        className="text-foreground! disabled:pointer-events-none"
      >
        <MicrophoneSlashIcon aria-hidden="true" className="size-icon" />
      </IconButton>
    );
  }

  const label =
    phase === 'recording'
      ? m.phone_voice_stop()
      : phase === 'transcribing'
        ? m.phone_voice_transcribing()
        : m.phone_voice_start();

  return (
    <IconButton
      disabled={disabled || phase === 'transcribing'}
      label={label}
      aria-pressed={phase === 'recording'}
      title={label}
      onClick={handleClick}
      className={`disabled:pointer-events-none ${
        phase === 'recording' ? 'bg-danger/15! text-danger! hover:bg-danger/20!' : 'text-foreground!'
      }`}
    >
      {phase === 'transcribing' ? (
        <CircleNotchIcon aria-hidden="true" className={reducedMotion ? 'size-icon' : 'size-icon animate-spin'} />
      ) : phase === 'recording' ? (
        <SquareIcon aria-hidden="true" weight="fill" className="size-icon" />
      ) : (
        <MicrophoneIcon aria-hidden="true" className="size-icon" />
      )}
    </IconButton>
  );
}
