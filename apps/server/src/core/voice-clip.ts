import { TRPCError } from '@trpc/server';
import { z } from 'zod';

export const MAX_VOICE_CLIP_BYTES = 512 * 1024;
export const MAX_VOICE_CLIP_BASE64_LENGTH = Math.ceil(MAX_VOICE_CLIP_BYTES / 3) * 4;
export const MAX_VOICE_CLIP_SECONDS = 30;
export const MAX_VOICE_CLIP_MS = MAX_VOICE_CLIP_SECONDS * 1000;
export const MIN_VOICE_CLIP_BYTES = 16;

export const VOICE_CLIP_MIME_TYPES = ['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav'] as const;
export type VoiceClipMimeType = (typeof VOICE_CLIP_MIME_TYPES)[number];

export const voiceClipMimeSchema = z.enum(VOICE_CLIP_MIME_TYPES);

export const transcribeClipInputSchema = z.strictObject({
  audioBase64: z
    .string()
    .min(16)
    .max(MAX_VOICE_CLIP_BASE64_LENGTH)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  mimeType: voiceClipMimeSchema,
  durationMs: z.number().int().min(100).max(MAX_VOICE_CLIP_MS),
});

export type TranscribeClipInput = z.infer<typeof transcribeClipInputSchema>;

export const transcribeClipOutputSchema = z.strictObject({
  // Thirty seconds of fast speech: an oral exam's answer is far longer than a command.
  text: z.string().min(1).max(2000),
});

const MIME_EXTENSIONS: Record<VoiceClipMimeType, string> = {
  'audio/webm': '.webm',
  'audio/mp4': '.m4a',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
};

export function clipExtensionForMime(mimeType: VoiceClipMimeType): string {
  return MIME_EXTENSIONS[mimeType];
}

export function hasValidMagicBytes(bytes: Uint8Array, mimeType: VoiceClipMimeType): boolean {
  switch (mimeType) {
    case 'audio/webm':
      return bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
    case 'audio/mp4':
      return bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
    case 'audio/ogg':
      return bytes.length >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53;
    case 'audio/wav':
      return (
        bytes.length >= 12 &&
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x41 &&
        bytes[10] === 0x56 &&
        bytes[11] === 0x45
      );
  }
}

export function decodeValidatedClip(input: TranscribeClipInput): Buffer {
  if (input.audioBase64.length % 4 !== 0) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid audio clip' });
  }
  const bytes = Buffer.from(input.audioBase64, 'base64');
  if (bytes.byteLength > MAX_VOICE_CLIP_BYTES) {
    throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: 'Audio clip too large' });
  }
  if (bytes.byteLength < MIN_VOICE_CLIP_BYTES || !hasValidMagicBytes(bytes, input.mimeType)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid audio clip' });
  }
  return bytes;
}
