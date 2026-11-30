import { join } from 'node:path';

export function voiceModels(root: string) {
  const whisper = join(root, 'sherpa-onnx-whisper-base');
  const piper = join(root, 'vits-piper-it_IT-paola-medium');
  return {
    vad: join(root, 'silero_vad.onnx'),
    encoder: join(whisper, 'base-encoder.int8.onnx'),
    decoder: join(whisper, 'base-decoder.int8.onnx'),
    tokens: join(whisper, 'base-tokens.txt'),
    tts: join(piper, 'it_IT-paola-medium.onnx'),
    ttsTokens: join(piper, 'tokens.txt'),
    data: join(piper, 'espeak-ng-data'),
  };
}
