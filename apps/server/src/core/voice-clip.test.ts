import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRPCError } from '@trpc/server';
import {
  decodeValidatedClip,
  hasValidMagicBytes,
  MAX_VOICE_CLIP_BYTES,
  MAX_VOICE_CLIP_MS,
  transcribeClipInputSchema,
  type VoiceClipMimeType,
} from './voice-clip.ts';

function clipWithHeader(header: number[], totalLength = 32): Buffer {
  const buf = Buffer.alloc(totalLength);
  for (let i = 0; i < header.length; i += 1) {
    buf[i] = header[i] ?? 0;
  }
  return buf;
}

const VALID_HEADERS: Record<VoiceClipMimeType, number[]> = {
  'audio/webm': [0x1a, 0x45, 0xdf, 0xa3],
  'audio/mp4': [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70],
  'audio/ogg': [0x4f, 0x67, 0x67, 0x53],
  'audio/wav': [0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45],
};

const MIME_TYPES: readonly VoiceClipMimeType[] = ['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav'];

void test('decodeValidatedClip accepts valid headers for all 4 MIME types', () => {
  for (const mimeType of MIME_TYPES) {
    const raw = clipWithHeader(VALID_HEADERS[mimeType]);
    assert.equal(hasValidMagicBytes(raw, mimeType), true);
    const parsed = transcribeClipInputSchema.parse({
      audioBase64: raw.toString('base64'),
      mimeType,
      durationMs: 1500,
    });
    const decoded = decodeValidatedClip(parsed);
    assert.equal(decoded.equals(raw), true);
  }
});

void test('decodeValidatedClip rejects mismatched magic bytes', () => {
  const wav = clipWithHeader(VALID_HEADERS['audio/wav']);
  const parsed = transcribeClipInputSchema.parse({
    audioBase64: wav.toString('base64'),
    mimeType: 'audio/webm',
    durationMs: 1200,
  });
  assert.throws(
    () => decodeValidatedClip(parsed),
    (err: unknown) => err instanceof TRPCError && err.code === 'BAD_REQUEST',
  );
});

void test('transcribeClipInputSchema rejects non-base64, oversize payload, and out-of-range durationMs', () => {
  const valid = clipWithHeader(VALID_HEADERS['audio/webm']);
  assert.equal(
    transcribeClipInputSchema.safeParse({
      audioBase64: 'not!valid!base64!!',
      mimeType: 'audio/webm',
      durationMs: 1000,
    }).success,
    false,
  );
  assert.equal(
    transcribeClipInputSchema.safeParse({
      audioBase64: valid.toString('base64'),
      mimeType: 'audio/webm',
      durationMs: 50,
    }).success,
    false,
  );
  assert.equal(
    transcribeClipInputSchema.safeParse({
      audioBase64: valid.toString('base64'),
      mimeType: 'audio/webm',
      durationMs: MAX_VOICE_CLIP_MS + 1,
    }).success,
    false,
  );
  const tooLargeSchema = Buffer.alloc(MAX_VOICE_CLIP_BYTES + 4);
  assert.equal(
    transcribeClipInputSchema.safeParse({
      audioBase64: tooLargeSchema.toString('base64'),
      mimeType: 'audio/webm',
      durationMs: 2000,
    }).success,
    false,
  );
  const slightlyOverLimit = Buffer.alloc(MAX_VOICE_CLIP_BYTES + 1);
  const parsedOverLimit = transcribeClipInputSchema.parse({
    audioBase64: slightlyOverLimit.toString('base64'),
    mimeType: 'audio/webm',
    durationMs: 2000,
  });
  assert.throws(
    () => decodeValidatedClip(parsedOverLimit),
    (err: unknown) => err instanceof TRPCError && err.code === 'PAYLOAD_TOO_LARGE',
  );
});

void test('decodeValidatedClip rejects padded base64 decoding over MAX_VOICE_CLIP_BYTES or under MIN_VOICE_CLIP_BYTES', () => {
  const badLen = {
    audioBase64: Buffer.from(VALID_HEADERS['audio/webm']).toString('base64').padEnd(16, 'A'),
    mimeType: 'audio/webm' as const,
    durationMs: 1000,
  };
  assert.throws(
    () => decodeValidatedClip(badLen),
    (err: unknown) => err instanceof TRPCError && err.code === 'BAD_REQUEST',
  );
  const short = transcribeClipInputSchema.parse({
    audioBase64: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]).toString(
      'base64',
    ),
    mimeType: 'audio/webm',
    durationMs: 1000,
  });
  assert.throws(
    () => decodeValidatedClip(short),
    (err: unknown) => err instanceof TRPCError && err.code === 'BAD_REQUEST',
  );
});
