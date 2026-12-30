import { parentPort, workerData } from 'node:worker_threads';
// The pinned CommonJS package exposes constructors through its default export.
import sherpa, { type OfflineRecognizer, type OfflineTts } from 'sherpa-onnx-node';
import { z } from 'zod';
import { createEndpoint } from './voice-endpoint.ts';
import { voiceModels } from './voice-models.ts';

const data: unknown = workerData;
const paths = voiceModels(z.strictObject({ modelDir: z.string() }).parse(data).modelDir);
const port = parentPort;
if (!port) throw new Error('Voice worker requires a port');
const vad = new sherpa.Vad(
  {
    sileroVad: {
      model: paths.vad,
      threshold: 0.5,
      minSilenceDuration: 0.7,
      minSpeechDuration: 0.2,
      windowSize: 512,
      maxSpeechDuration: 30,
    },
    sampleRate: 16000,
    numThreads: 1,
    provider: 'cpu',
    debug: false,
  },
  32,
);
const requestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('accept'), pcm: z.instanceof(Uint8Array).refine((v) => v.length <= 65536) }),
  z.strictObject({ op: z.literal('transcribe') }),
  z.strictObject({ op: z.literal('synthesize'), text: z.string().min(1).max(400) }),
]);
const samples = new Float32Array(16000 * 30);
let length = 0;
let pending = Buffer.alloc(0);
// The VAD alone missed the first phrase of a capture (owner, 2026-12-02): the level endpoint also ends it.
const endpoint = createEndpoint();
let ended = false;
let detected = false;
let recognizer: OfflineRecognizer | undefined;
let tts: OfflineTts | undefined;
port.on('message', (raw: unknown) => {
  try {
    const request = requestSchema.parse(raw);
    if (request.op === 'accept') {
      const bytes = Buffer.concat([pending, request.pcm]);
      let offset = 0;
      let maxLevel = 0;
      let processed = false;
      while (offset + 2048 <= bytes.length && length + 512 <= samples.length) {
        const frame = samples.subarray(length, length + 512);
        for (let i = 0; i < 512; i++) {
          const value = bytes.readFloatLE(offset + i * 4);
          frame[i] = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
        }
        vad.acceptWaveform(frame);
        ended = endpoint.push(frame) || ended;
        maxLevel = Math.max(maxLevel, endpoint.level());
        processed = true;
        detected ||= vad.isDetected() || !vad.isEmpty();
        length += 512;
        offset += 2048;
      }
      pending = Buffer.from(bytes.subarray(offset, offset + 2047));
      port.postMessage({
        end: ended || !vad.isEmpty() || length + 512 > samples.length,
        level: processed ? maxLevel : endpoint.level(),
      });
    } else if (request.op === 'transcribe') {
      // Either detector is enough: the VAD alone refused stopped captures whose first phrase it missed.
      if (!length || !(detected || endpoint.heard())) throw new Error('No speech');
      recognizer ??= new sherpa.OfflineRecognizer({
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          whisper: { encoder: paths.encoder, decoder: paths.decoder, language: 'it', task: 'transcribe' },
          tokens: paths.tokens,
          numThreads: 4,
          provider: 'cpu',
          debug: false,
        },
      });
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples: samples.subarray(0, length), sampleRate: 16000 });
      recognizer.decode(stream);
      port.postMessage({ text: recognizer.getResult(stream).text });
    } else {
      tts ??= new sherpa.OfflineTts({
        model: {
          vits: { model: paths.tts, tokens: paths.ttsTokens, dataDir: paths.data },
          numThreads: 2,
          provider: 'cpu',
          debug: false,
        },
        maxNumSentences: 1,
      });
      const audio = tts.generate({ text: request.text, sid: 0, speed: 1 });
      port.postMessage({ samples: audio.samples, sampleRate: audio.sampleRate });
    }
  } catch {
    port.postMessage({ error: true });
  }
});
port.postMessage({ ready: true });
