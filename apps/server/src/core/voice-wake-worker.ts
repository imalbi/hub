import { parentPort, workerData } from 'node:worker_threads';
import sherpa from 'sherpa-onnx-node';
import { z } from 'zod';
import { wakeModels } from './voice-keywords.ts';

const raw: unknown = workerData;
const data = z.strictObject({ modelDir: z.string(), keywordsFile: z.string(), threshold: z.number() }).parse(raw);
const port = parentPort;
if (!port) throw new Error('Wake worker requires a port');
const paths = wakeModels(data.modelDir);
const spotter = new sherpa.KeywordSpotter({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    transducer: { encoder: paths.encoder, decoder: paths.decoder, joiner: paths.joiner },
    tokens: paths.tokens,
    numThreads: 1,
    provider: 'cpu',
    debug: false,
  },
  keywordsFile: data.keywordsFile,
  keywordsThreshold: data.threshold,
  keywordsScore: 1,
  numTrailingBlanks: 1,
  maxActivePaths: 4,
});
const stream = spotter.createStream();
const requestSchema = z.strictObject({
  op: z.literal('accept'),
  pcm: z.instanceof(Uint8Array).refine((v) => v.length <= 65536),
});
let pending = Buffer.alloc(0);
port.on('message', (message: unknown) => {
  try {
    const request = requestSchema.parse(message);
    const bytes = Buffer.concat([pending, request.pcm]);
    const size = Math.floor(bytes.length / 4);
    const samples = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      const value = bytes.readFloatLE(i * 4);
      samples[i] = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
    }
    pending = Buffer.from(bytes.subarray(size * 4));
    stream.acceptWaveform({ samples, sampleRate: 16000 });
    let hit = false;
    while (spotter.isReady(stream)) {
      spotter.decode(stream);
      if (spotter.getResult(stream).keyword) {
        hit = true;
        break;
      }
    }
    port.postMessage({ end: hit });
  } catch {
    port.postMessage({ error: true });
  }
});
port.postMessage({ ready: true });
