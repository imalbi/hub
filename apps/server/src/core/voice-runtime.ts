import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { envWithNodeBin } from './exec.ts';
import { voiceModels } from './voice-models.ts';
import { selectWakeKeyword, wakeModels } from './voice-keywords.ts';
import { clipExtensionForMime, MAX_VOICE_CLIP_SECONDS } from './voice-clip.ts';
import type { VoiceDeps, VoiceSession } from './voice.ts';

async function session(
  config: Parameters<VoiceDeps['session']>[0],
  signal: AbortSignal,
  wake = false,
): Promise<VoiceSession> {
  let temp: string | undefined;
  let workerData: { modelDir: string; keywordsFile?: string; threshold?: number } = { modelDir: config.modelDir };
  if (wake) {
    if (!config.wake) throw new Error('Wake disabled');
    const paths = wakeModels(config.wake.modelDir);
    await Promise.all(Object.values(paths).map((file) => access(file)));
    const [keywords, tokens] = await Promise.all([
      readFile(join(config.wake.modelDir, 'keywords.txt'), 'utf8'),
      readFile(paths.tokens, 'utf8'),
    ]);
    const selected = selectWakeKeyword(keywords, config.wake.phrase, tokens);
    signal.throwIfAborted();
    temp = await mkdtemp(join(tmpdir(), 'hub-wake-'));
    try {
      const keywordsFile = join(temp, 'keywords.txt');
      await writeFile(keywordsFile, selected, { mode: 0o600 });
      workerData = { modelDir: config.wake.modelDir, keywordsFile, threshold: config.wake.threshold };
    } catch (error) {
      await rm(temp, { recursive: true, force: true });
      throw error;
    }
  } else {
    await Promise.all(Object.values(voiceModels(config.modelDir)).map((file) => access(file)));
    signal.throwIfAborted();
  }
  let worker: Worker;
  try {
    worker = new Worker(new URL(wake ? './voice-wake-worker.ts' : './voice-worker.ts', import.meta.url), {
      workerData,
      stdout: true,
      stderr: true,
    });
  } catch {
    if (temp) await rm(temp, { recursive: true, force: true });
    throw new Error('Voice worker unavailable');
  }
  // Native diagnostics may include paths or input. Only bounded domain errors leave this worker.
  worker.stdout.resume();
  worker.stderr.resume();
  let pending: { resolve: (value: unknown) => void; reject: (error: Error) => void } | undefined;
  let ended = false;
  const exited = new Promise<void>((resolve) => {
    worker.once('exit', () => {
      ended = true;
      pending?.reject(new Error('Voice worker stopped'));
      resolve();
    });
  });
  worker.on('error', () => pending?.reject(new Error('Voice worker failed')));
  worker.on('message', (value: unknown) => {
    pending?.resolve(value);
    pending = undefined;
  });
  function receive() {
    signal.throwIfAborted();
    if (ended || pending) throw new Error('Voice worker unavailable');
    return new Promise<unknown>((resolve, reject) => {
      pending = { resolve, reject };
    });
  }
  function request(value: unknown) {
    const reply = receive();
    // Node workers have no browser target origin.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    worker.postMessage(value);
    return reply;
  }
  function abort() {
    void worker.terminate();
  }
  signal.addEventListener('abort', abort, { once: true });
  async function close() {
    signal.removeEventListener('abort', abort);
    if (!ended) await worker.terminate();
    await exited;
    if (temp) await rm(temp, { recursive: true, force: true });
  }
  try {
    z.object({ ready: z.literal(true) }).parse(await receive());
    return {
      accept: async (pcm, onLevel) => {
        const reply = z
          .object({ end: z.boolean(), level: z.number().min(0).max(1).optional() })
          .parse(await request({ op: 'accept', pcm }));
        if (reply.level !== undefined) onLevel?.(reply.level);
        return reply.end;
      },
      transcribe: async () => z.object({ text: z.string() }).parse(await request({ op: 'transcribe' })).text,
      synthesize: async (text) =>
        z
          .object({
            samples: z.instanceof(Float32Array).refine((samples) => samples.length <= 22050 * 40),
            sampleRate: z.literal(22050),
          })
          .parse(await request({ op: 'synthesize', text })),
      close,
    };
  } catch {
    await close();
    throw new Error('Voice worker unavailable');
  }
}

type AudioSpawn = (bin: string, args: string[]) => ChildProcessWithoutNullStreams;
function defaultAudioSpawn(bin: string, args: string[]) {
  return spawn(bin, args, { env: envWithNodeBin(), stdio: ['pipe', 'pipe', 'pipe'] });
}
function audioProcess(
  bin: 'pw-record' | 'pw-play' | 'ffmpeg',
  args: string[],
  signal: AbortSignal,
  spawnAudio: AudioSpawn,
) {
  signal.throwIfAborted();
  const child = spawnAudio(bin, args);
  child.stderr.resume();
  let failure = false;
  let ended = false;
  child.on('error', () => {
    failure = true;
  });
  child.stdin.on('error', () => {
    failure = true;
  });
  const finished = new Promise<void>((resolve) => {
    child.once('close', (code) => {
      ended = true;
      failure ||= code !== 0;
      resolve();
    });
  });
  let force: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    if (ended || force) return;
    child.kill('SIGTERM');
    force = setTimeout(() => child.kill('SIGKILL'), 1000);
    force.unref();
  }
  signal.addEventListener('abort', stop, { once: true });
  async function close() {
    signal.removeEventListener('abort', stop);
    stop();
    await finished;
    clearTimeout(force);
  }
  return { child, close, finished, failed: () => failure };
}

export function createVoiceRuntime(spawnAudio: AudioSpawn = defaultAudioSpawn): VoiceDeps {
  return {
    session,
    wake: (config, signal) => session(config, signal, true),
    capture: async function* (source, signal, continuous = false) {
      const process = audioProcess(
        'pw-record',
        [
          '--raw',
          '--format',
          'f32',
          '--rate',
          '16000',
          '--channels',
          '1',
          '--target',
          source,
          ...(continuous ? [] : ['--sample-count', '480000']),
          '-',
        ],
        signal,
        spawnAudio,
      );
      try {
        for await (const raw of process.child.stdout) {
          if (signal.aborted) break;
          const chunk: unknown = raw;
          if (!(chunk instanceof Buffer)) throw new Error('Invalid PCM');
          for (let offset = 0; offset < chunk.length; offset += 65536) yield chunk.subarray(offset, offset + 65536);
        }
        await process.finished;
        if (!signal.aborted && process.failed()) throw new Error('Audio unavailable');
      } finally {
        await process.close();
      }
    },
    decodeClip: async function* (clip, mimeType, signal) {
      signal.throwIfAborted();
      const tempDir = await mkdtemp(join(tmpdir(), 'hub-voice-clip-'));
      const clipPath = join(tempDir, `clip${clipExtensionForMime(mimeType)}`);
      let process: ReturnType<typeof audioProcess> | undefined;
      try {
        await writeFile(clipPath, clip, { mode: 0o600 });
        signal.throwIfAborted();
        process = audioProcess(
          'ffmpeg',
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            clipPath,
            '-vn',
            '-sn',
            '-dn',
            '-map',
            '0:a:0',
            '-t',
            String(MAX_VOICE_CLIP_SECONDS),
            '-f',
            'f32le',
            '-ac',
            '1',
            '-ar',
            '16000',
            'pipe:1',
          ],
          signal,
          spawnAudio,
        );
        const maxPcmBytes = 16000 * 4 * MAX_VOICE_CLIP_SECONDS;
        let totalBytes = 0;
        for await (const raw of process.child.stdout) {
          if (signal.aborted) break;
          const chunk: unknown = raw;
          if (!(chunk instanceof Buffer)) throw new Error('Invalid PCM');
          for (let offset = 0; offset < chunk.length; offset += 65536) {
            const remaining = maxPcmBytes - totalBytes;
            if (remaining <= 0) break;
            const end = Math.min(offset + 65536, offset + remaining);
            const slice = chunk.subarray(offset, end);
            totalBytes += slice.byteLength;
            yield slice;
            if (totalBytes >= maxPcmBytes) break;
          }
          if (totalBytes >= maxPcmBytes) break;
        }
        await process.finished;
        if (!signal.aborted && process.failed()) throw new Error('Audio decode failed');
      } finally {
        await process?.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    },
    play: async (samples, sampleRate, signal) => {
      const process = audioProcess(
        'pw-play',
        [
          '--raw',
          '--format',
          'f32',
          '--rate',
          String(sampleRate),
          '--channels',
          '1',
          '--target',
          '@DEFAULT_AUDIO_SINK@',
          '-',
        ],
        signal,
        spawnAudio,
      );
      process.child.stdout.resume();
      try {
        const bytes = Buffer.alloc(samples.length * 4);
        for (let i = 0; i < samples.length; i++) bytes.writeFloatLE(samples[i], i * 4);
        for (let offset = 0; offset < bytes.length; offset += 65536) {
          signal.throwIfAborted();
          if (!process.child.stdin.write(bytes.subarray(offset, offset + 65536)))
            await once(process.child.stdin, 'drain', { signal });
        }
        process.child.stdin.end();
        await process.finished;
        signal.throwIfAborted();
        if (process.failed()) throw new Error('Audio unavailable');
      } finally {
        await process.close();
      }
    },
  };
}
export const voiceRuntime = createVoiceRuntime();
