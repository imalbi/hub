// The pinned upstream package supplies JSDoc but no TypeScript declarations.
declare module 'sherpa-onnx-node' {
  export class Vad {
    constructor(config: Record<string, unknown>, bufferSeconds: number);
    acceptWaveform(samples: Float32Array): void;
    isEmpty(): boolean;
    isDetected(): boolean;
  }
  export type OfflineStream = {
    acceptWaveform: (wave: { samples: Float32Array; sampleRate: number }) => void;
  };
  export class OfflineRecognizer {
    constructor(config: Record<string, unknown>);
    createStream(): OfflineStream;
    decode(stream: OfflineStream): void;
    getResult(stream: OfflineStream): { text: string };
  }
  export class KeywordSpotter {
    constructor(config: Record<string, unknown>);
    createStream(): OfflineStream;
    isReady(stream: OfflineStream): boolean;
    decode(stream: OfflineStream): void;
    getResult(stream: OfflineStream): { keyword: string };
  }
  export class OfflineTts {
    constructor(config: Record<string, unknown>);
    generate(input: { text: string; sid: number; speed: number }): { samples: Float32Array; sampleRate: number };
  }
  const sherpa: {
    Vad: typeof Vad;
    OfflineRecognizer: typeof OfflineRecognizer;
    KeywordSpotter: typeof KeywordSpotter;
    OfflineTts: typeof OfflineTts;
  };
  export default sherpa;
}
