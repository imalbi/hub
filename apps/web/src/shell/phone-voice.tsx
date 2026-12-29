import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { CircleNotchIcon, MicrophoneIcon, MicrophoneSlashIcon, SquareIcon, XIcon } from '@phosphor-icons/react';
import { TRPCClientError } from '@trpc/client';
import { IconButton } from '../components/ui/button.tsx';
import { toast } from '../components/ui/toast-stack.tsx';
import { useInteractionReducedMotion } from '../components/ui/ui-interaction-motion.ts';
import { openMicLevel, type MicLevel } from '../lib/mic-level.ts';
import { isPeerOfflineError } from '../lib/peer-error.ts';
import { useTRPCClient } from '../lib/trpc.ts';
import { time } from '../modules/media/player-bar.tsx';
import { m } from '../paraglide/messages.js';

type AudioClipMime = 'audio/webm' | 'audio/mp4' | 'audio/ogg' | 'audio/wav';
type VoicePhase = 'idle' | 'recording' | 'transcribing';

const MAX_VOICE_CLIP_BYTES = 512 * 1024;
const MAX_VOICE_CLIP_MS = 30_000;
const NEAR_LIMIT_MS = 25_000;
const MIN_VOICE_CLIP_BYTES = 16;
const LEVEL_BAR_COUNT = 48;
const LEVEL_SAMPLE_MS = 90;
const LEVEL_REDUCED_SAMPLE_MS = 250;
const MIN_BAR_PX = 2;
const MAX_BAR_PX = 28;
const LEVEL_BAR_KEYS = Array.from({ length: LEVEL_BAR_COUNT }, (_, index) => index);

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

const formatVoiceTime = (ms: number) => time(Math.min(MAX_VOICE_CLIP_MS, Math.max(0, ms)) / 1000);

const MAX_VOICE_TIME_LABEL = formatVoiceTime(MAX_VOICE_CLIP_MS);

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
  nearLimitTimer: ReturnType<typeof setTimeout> | null;
  frame: number | null;
  meter: MicLevel | null;
  events: AbortController | null;
}

function releaseRecordingHandles(handles: RecordingHandles): void {
  if (handles.timer !== null) {
    clearTimeout(handles.timer);
    handles.timer = null;
  }
  if (handles.nearLimitTimer !== null) {
    clearTimeout(handles.nearLimitTimer);
    handles.nearLimitTimer = null;
  }
  if (handles.frame !== null) {
    cancelAnimationFrame(handles.frame);
    handles.frame = null;
  }
  handles.meter?.close();
  handles.meter = null;
  if (handles.events) {
    handles.events.abort();
    handles.events = null;
  }
  stopMediaStream(handles.stream);
  handles.stream = null;
  handles.recorder = null;
}

function readBarHeightPx(meter: MicLevel): number {
  return Math.max(MIN_BAR_PX, Math.round(Math.min(1, meter.read() * 2) * MAX_BAR_PX));
}

function stopRecorderSafely(recorder: MediaRecorder | null): void {
  if (!recorder || recorder.state === 'inactive') return;
  try {
    recorder.stop();
  } catch {
    // Ignore teardown errors when stopping an errored or unmounting recorder.
  }
}

export interface PhoneVoiceController {
  phase: VoicePhase;
  active: boolean;
  hasLevel: boolean;
  nearLimit: boolean;
  announcement: string;
  reducedMotion: boolean;
  bindMic: (node: HTMLButtonElement | null) => void;
  bindStop: (node: HTMLButtonElement | null) => void;
  bindCancel: (node: HTMLButtonElement | null) => void;
  bindLevels: (node: HTMLSpanElement | null) => void;
  bindClock: (node: HTMLSpanElement | null) => void;
  bindProgress: (node: HTMLSpanElement | null) => void;
  start: () => void;
  stop: () => void;
  cancel: () => void;
}

export function usePhoneVoice({ onTranscript }: { onTranscript: (text: string) => void }): PhoneVoiceController {
  const client = useTRPCClient();
  const reducedMotion = useInteractionReducedMotion();
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [hasLevel, setHasLevel] = useState(true);
  const [nearLimit, setNearLimit] = useState(false);
  const [announcement, setAnnouncement] = useState('');

  const mountedRef = useRef(true);
  const recordingIdRef = useRef(0);
  const jobRef = useRef(0);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const prevPhaseRef = useRef<VoicePhase>('idle');
  const onTranscriptRef = useRef(onTranscript);
  const reducedMotionRef = useRef(reducedMotion);
  const micRef = useRef<HTMLButtonElement>(null);
  const stopRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const levelsRef = useRef<HTMLSpanElement>(null);
  const clockRef = useRef<HTMLSpanElement>(null);
  const progressRef = useRef<HTMLSpanElement>(null);
  const handlesRef = useRef<RecordingHandles>({
    recorder: null,
    stream: null,
    timer: null,
    nearLimitTimer: null,
    frame: null,
    meter: null,
    events: null,
  });

  useEffect(() => {
    onTranscriptRef.current = onTranscript;
  }, [onTranscript]);

  useEffect(() => {
    reducedMotionRef.current = reducedMotion;
  }, [reducedMotion]);

  useEffect(() => {
    mountedRef.current = true;
    const handles = handlesRef.current;
    return () => {
      mountedRef.current = false;
      recordingIdRef.current += 1;
      jobRef.current += 1;
      uploadAbortRef.current?.abort();
      uploadAbortRef.current = null;
      const recorder = handles.recorder;
      releaseRecordingHandles(handles);
      stopRecorderSafely(recorder);
    };
  }, []);

  useEffect(() => {
    const previous = prevPhaseRef.current;
    prevPhaseRef.current = phase;
    if (previous === phase) return;
    if (phase === 'recording') {
      stopRef.current?.focus({ preventScroll: true });
      return;
    }
    if (phase === 'transcribing') {
      cancelRef.current?.focus({ preventScroll: true });
      return;
    }
    micRef.current?.focus({ preventScroll: true });
  }, [phase]);

  function finishToIdle(nextAnnouncement = '') {
    setNearLimit(false);
    setPhase('idle');
    setAnnouncement(nextAnnouncement);
  }

  async function uploadClip(blob: Blob, durationMs: number, fallbackMime: string, mineJob: number) {
    const isStale = () => !mountedRef.current || mineJob !== jobRef.current;
    if (isStale()) return;

    const mimeType = normalizeAudioMime(blob.type || fallbackMime);
    if (!mimeType) {
      finishToIdle();
      toast.error(m.phone_voice_error());
      return;
    }

    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (isStale()) return;
    if (bytes.byteLength < MIN_VOICE_CLIP_BYTES) {
      finishToIdle();
      toast.error(m.phone_voice_empty());
      return;
    }
    if (bytes.byteLength > MAX_VOICE_CLIP_BYTES) {
      finishToIdle();
      toast.error(m.phone_voice_too_large());
      return;
    }

    const controller = new AbortController();
    uploadAbortRef.current = controller;
    try {
      const result = await client.voice.transcribeClip.mutate(
        {
          audioBase64: bytesToBase64(bytes),
          mimeType,
          durationMs: Math.min(MAX_VOICE_CLIP_MS, Math.max(100, Math.round(durationMs))),
        },
        { signal: controller.signal },
      );
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      if (isStale()) return;
      const cleaned = result.text.trim();
      if (!cleaned) {
        finishToIdle();
        toast.error(m.phone_voice_empty());
        return;
      }
      onTranscriptRef.current(cleaned);
      finishToIdle();
    } catch (error) {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      if (isStale()) return;
      finishToIdle();
      toast.error(resolveUploadErrorMessage(error));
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

    const meter = openMicLevel(stream);
    const events = new AbortController();
    const recordingId = recordingIdRef.current + 1;
    recordingIdRef.current = recordingId;

    const handles = handlesRef.current;
    releaseRecordingHandles(handles);
    handles.recorder = recorder;
    handles.stream = stream;
    handles.timer = null;
    handles.nearLimitTimer = null;
    handles.frame = null;
    handles.meter = meter;
    handles.events = events;

    let activeMeter = meter;
    const chunks: Blob[] = [];
    let totalBytes = 0;
    let oversized = false;
    const startedAt = performance.now();
    let lastSecond = -1;
    let lastSampleAt = -Infinity;

    recorder.addEventListener(
      'dataavailable',
      (event) => {
        if (recordingId !== recordingIdRef.current) return;
        if (!event.data || event.data.size <= 0) return;
        totalBytes += event.data.size;
        if (totalBytes > MAX_VOICE_CLIP_BYTES) {
          oversized = true;
          stopRecorderSafely(recorder);
          return;
        }
        chunks.push(event.data);
      },
      { signal: events.signal },
    );

    recorder.addEventListener(
      'error',
      () => {
        if (recordingId !== recordingIdRef.current) return;
        recordingIdRef.current += 1;
        releaseRecordingHandles(handlesRef.current);
        stopRecorderSafely(recorder);
        if (mountedRef.current) {
          finishToIdle();
          toast.error(m.phone_voice_error());
        }
      },
      { signal: events.signal, once: true },
    );

    recorder.addEventListener(
      'stop',
      () => {
        if (recordingId !== recordingIdRef.current) return;
        recordingIdRef.current += 1;
        const elapsedMs = performance.now() - startedAt;
        const effectiveMime = recorder.mimeType || chosenMime || 'audio/webm';
        releaseRecordingHandles(handlesRef.current);
        if (!mountedRef.current) return;
        if (oversized) {
          finishToIdle();
          toast.error(m.phone_voice_too_large());
          return;
        }
        const mineJob = jobRef.current + 1;
        jobRef.current = mineJob;
        setNearLimit(false);
        setPhase('transcribing');
        setAnnouncement(m.phone_voice_transcribing());
        const blob = new Blob(chunks, { type: effectiveMime });
        void uploadClip(blob, elapsedMs, effectiveMime, mineJob);
      },
      { signal: events.signal, once: true },
    );

    function drawFrame() {
      if (recordingId !== recordingIdRef.current) return;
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
      if (activeMeter && levelsRef.current && now - lastSampleAt >= sampleGap) {
        lastSampleAt = now;
        try {
          const height = readBarHeightPx(activeMeter);
          const container = levelsRef.current;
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
        } catch {
          activeMeter = null;
          handlesRef.current.meter?.close();
          handlesRef.current.meter = null;
          if (mountedRef.current) {
            setHasLevel(false);
          }
        }
      }
      handlesRef.current.frame = requestAnimationFrame(drawFrame);
    }

    handlesRef.current.nearLimitTimer = setTimeout(() => {
      if (recordingId !== recordingIdRef.current || !mountedRef.current) return;
      if (clockRef.current) {
        clockRef.current.textContent = formatVoiceTime(Math.max(performance.now() - startedAt, NEAR_LIMIT_MS));
      }
      setNearLimit(true);
      setAnnouncement(m.phone_voice_limit_soon());
    }, NEAR_LIMIT_MS);

    handlesRef.current.timer = setTimeout(() => {
      if (recordingId !== recordingIdRef.current) return;
      stopRecorderSafely(recorder);
    }, MAX_VOICE_CLIP_MS);

    setHasLevel(meter !== null);
    setNearLimit(false);
    setPhase('recording');
    setAnnouncement(m.phone_voice_started());
    handlesRef.current.frame = requestAnimationFrame(drawFrame);
    recorder.start(250);
  }

  function stop() {
    if (phase !== 'recording') return;
    stopRecorderSafely(handlesRef.current.recorder);
  }

  function cancel() {
    if (phase === 'idle') return;
    recordingIdRef.current += 1;
    jobRef.current += 1;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    const recorder = handlesRef.current.recorder;
    releaseRecordingHandles(handlesRef.current);
    stopRecorderSafely(recorder);
    finishToIdle(m.phone_voice_cancelled());
  }

  function start() {
    if (phase !== 'idle') return;
    void startRecording();
  }

  const cancelByKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    cancel();
  });
  useEffect(() => {
    if (phase === 'idle') return undefined;
    document.addEventListener('keydown', cancelByKey);
    return () => document.removeEventListener('keydown', cancelByKey);
  }, [phase]);

  return {
    phase,
    active: phase !== 'idle',
    hasLevel,
    nearLimit,
    announcement,
    reducedMotion,
    bindMic: (node) => {
      micRef.current = node;
    },
    bindStop: (node) => {
      stopRef.current = node;
    },
    bindCancel: (node) => {
      cancelRef.current = node;
    },
    bindLevels: (node) => {
      levelsRef.current = node;
    },
    bindClock: (node) => {
      clockRef.current = node;
    },
    bindProgress: (node) => {
      progressRef.current = node;
    },
    start,
    stop,
    cancel,
  };
}

export function PhoneVoiceButton({
  voice,
  pcOffline,
  disabled,
}: {
  voice: PhoneVoiceController;
  pcOffline: boolean;
  disabled?: boolean;
}) {
  const { active, bindMic, start } = voice;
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

  return (
    <IconButton
      ref={bindMic}
      disabled={disabled || active}
      label={m.phone_voice_start()}
      title={m.phone_voice_start()}
      onClick={start}
      className="text-foreground! disabled:pointer-events-none"
    >
      <MicrophoneIcon aria-hidden="true" className="size-icon" />
    </IconButton>
  );
}

/** Covers its `relative` parent, one touch row tall, while a clip is recorded or transcribed, and says each step. */
export function PhoneVoiceBar({ voice }: { voice: PhoneVoiceController }) {
  return (
    <>
      <VoiceSteps voice={voice} />
      <output aria-live="polite" className="sr-only">
        {voice.announcement}
      </output>
    </>
  );
}

function VoiceSteps({ voice }: { voice: PhoneVoiceController }) {
  const {
    phase,
    hasLevel,
    nearLimit,
    reducedMotion,
    bindCancel,
    bindLevels,
    bindProgress,
    bindClock,
    bindStop,
    stop,
    cancel,
  } = voice;
  if (phase === 'idle') return null;

  if (phase === 'transcribing') {
    return (
      <div data-voice-bar className="absolute inset-0 flex h-touch items-center gap-xs">
        <IconButton
          ref={bindCancel}
          label={m.phone_voice_cancel()}
          title={m.phone_voice_cancel()}
          onClick={cancel}
          className="text-muted-foreground hover:text-foreground"
        >
          <XIcon aria-hidden="true" className="size-icon" />
        </IconButton>
        <span className="flex min-w-0 flex-1 items-center gap-xs text-label text-muted-foreground">
          <CircleNotchIcon
            aria-hidden="true"
            className={reducedMotion ? 'size-icon shrink-0' : 'size-icon shrink-0 animate-spin'}
          />
          <span className="truncate">{m.phone_voice_transcribing()}</span>
        </span>
      </div>
    );
  }

  return (
    <div
      data-voice-bar
      data-near-limit={nearLimit ? 'true' : undefined}
      className="absolute inset-0 flex h-touch items-center gap-xs"
    >
      <IconButton
        ref={bindCancel}
        label={m.phone_voice_cancel()}
        title={m.phone_voice_cancel()}
        onClick={cancel}
        className="text-muted-foreground hover:text-foreground"
      >
        <XIcon aria-hidden="true" className="size-icon" />
      </IconButton>
      {hasLevel && (
        <div className="flex min-w-0 flex-1 flex-col justify-center gap-3xs">
          <span
            ref={bindLevels}
            data-voice-levels
            aria-hidden="true"
            className="flex h-xl items-center justify-end gap-3xs overflow-hidden"
          >
            {LEVEL_BAR_KEYS.map((key) => (
              <span
                key={key}
                className={`h-3xs w-3xs shrink-0 rounded-full ${nearLimit ? 'bg-danger' : 'bg-foreground'}`}
              />
            ))}
          </span>
          <span aria-hidden="true" className="h-3xs w-full overflow-hidden rounded-full bg-muted">
            <span
              ref={bindProgress}
              data-voice-progress
              className={`block h-full origin-left rounded-full ${nearLimit ? 'bg-danger' : 'bg-foreground'}`}
              style={{ transform: 'scaleX(0)' }}
            />
          </span>
        </div>
      )}
      <span
        role="timer"
        data-near-limit={nearLimit ? 'true' : undefined}
        className={`text-figure whitespace-nowrap ${hasLevel ? '' : 'flex-1 text-center'} ${
          nearLimit ? 'text-danger' : 'text-foreground'
        }`}
      >
        <span ref={bindClock}>0:00</span>{' '}
        <span className={nearLimit ? 'text-danger/80' : 'text-muted-foreground'}>
          {m.phone_voice_limit({ limit: MAX_VOICE_TIME_LABEL })}
        </span>
      </span>
      <IconButton
        ref={bindStop}
        variant="primary"
        label={m.phone_voice_stop()}
        title={m.phone_voice_stop()}
        onClick={stop}
      >
        <SquareIcon aria-hidden="true" weight="fill" className="size-icon-sm" />
      </IconButton>
    </div>
  );
}
