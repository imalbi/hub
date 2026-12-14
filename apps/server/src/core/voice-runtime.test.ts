import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { createVoiceRuntime } from './voice-runtime.ts';

void test('PCM capture uses fixed arguments and kills a child that ignores cancellation', async () => {
  let args: string[] = [];
  let binary = '';
  const runtime = createVoiceRuntime((bin, options) => {
    binary = bin;
    args = options;
    return spawn(
      process.execPath,
      ['-e', "process.on('SIGTERM',()=>{});process.stdout.write(Buffer.alloc(2048));setInterval(()=>{},1000)"],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
  });
  const controller = new AbortController();
  const stream = runtime.capture('fixture-source', controller.signal)[Symbol.asyncIterator]();
  const first = await stream.next();
  assert.equal(first.value?.length, 2048);
  controller.abort();
  await stream.return?.();
  assert.equal(binary, 'pw-record');
  assert.deepEqual(args, [
    '--raw',
    '--format',
    'f32',
    '--rate',
    '16000',
    '--channels',
    '1',
    '--target',
    'fixture-source',
    '--sample-count',
    '480000',
    '-',
  ]);
});
void test('playback writes raw PCM to the default sink and reports process failure', async () => {
  let args: string[] = [];
  const runtime = createVoiceRuntime((bin, options) => {
    assert.equal(bin, 'pw-play');
    args = options;
    return spawn(
      process.execPath,
      [
        '-e',
        "let bytes=0;process.stdin.on('data',b=>bytes+=b.length);process.stdin.on('end',()=>process.exit(bytes===8?0:2))",
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
  });
  await runtime.play(new Float32Array([0, 0.5]), 22050, new AbortController().signal);
  assert.deepEqual(args, [
    '--raw',
    '--format',
    'f32',
    '--rate',
    '22050',
    '--channels',
    '1',
    '--target',
    '@DEFAULT_AUDIO_SINK@',
    '-',
  ]);
  const failure = createVoiceRuntime(() =>
    spawn(process.execPath, ['-e', 'process.exit(2)'], { stdio: ['pipe', 'pipe', 'pipe'] }),
  );
  await assert.rejects(
    () => failure.play(new Float32Array(1), 22050, new AbortController().signal),
    /Audio unavailable/,
  );
});
void test('missing models reject worker initialization without starting audio', async () => {
  const runtime = createVoiceRuntime(() => assert.fail('must not capture'));
  await assert.rejects(() =>
    runtime.session(
      { enabled: true, input: 'fixture', modelDir: '/tmp/absent-voice-model-fixture' },
      new AbortController().signal,
    ),
  );
});
void test('continuous wake capture keeps fixed PCM arguments without the utterance sample cap', async () => {
  let args: string[] = [];
  const runtime = createVoiceRuntime((_bin, options) => {
    args = options;
    return spawn(process.execPath, ['-e', 'process.stdout.write(Buffer.alloc(4))'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  });
  for await (const pcm of runtime.capture('fixture-source', new AbortController().signal, true))
    assert.equal(pcm.byteLength, 4);
  assert.equal(args.includes('--sample-count'), false);
  assert.deepEqual(args.slice(-3), ['--target', 'fixture-source', '-']);
});
void test('decodeClip runs ffmpeg on a 0600 temp file, streams PCM chunks, cleans up, and rejects failures', async () => {
  const { statSync, existsSync } = await import('node:fs');
  let binary = '';
  let args: string[] = [];
  let tempPath = '';
  let mode = 0;
  const runtime = createVoiceRuntime((bin, options) => {
    binary = bin;
    args = options;
    const inputIdx = options.indexOf('-i');
    tempPath = inputIdx >= 0 ? (options[inputIdx + 1] ?? '') : '';
    if (tempPath) mode = statSync(tempPath).mode & 0o777;
    return spawn(process.execPath, ['-e', 'process.stdout.write(Buffer.alloc(2048))'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  });
  const chunks: Uint8Array[] = [];
  if (!runtime.decodeClip) assert.fail('decodeClip missing');
  for await (const pcm of runtime.decodeClip(
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    'audio/mp4',
    new AbortController().signal,
  )) {
    chunks.push(pcm);
  }
  assert.equal(binary, 'ffmpeg');
  assert.equal(mode, 0o600);
  assert.equal(tempPath.endsWith('.m4a'), true);
  assert.equal(existsSync(tempPath), false);
  assert.deepEqual(args, [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    tempPath,
    '-vn',
    '-sn',
    '-dn',
    '-map',
    '0:a:0',
    '-t',
    '30',
    '-f',
    'f32le',
    '-ac',
    '1',
    '-ar',
    '16000',
    'pipe:1',
  ]);
  assert.equal(
    chunks.reduce((sum, c) => sum + c.byteLength, 0),
    2048,
  );

  const failing = createVoiceRuntime(() =>
    spawn(process.execPath, ['-e', 'process.exit(1)'], { stdio: ['pipe', 'pipe', 'pipe'] }),
  );
  if (!failing.decodeClip) assert.fail('decodeClip missing');
  await assert.rejects(async () => {
    for await (const _ of failing.decodeClip!(new Uint8Array(16), 'audio/webm', new AbortController().signal)) {
      // drain
    }
  }, /Audio decode failed/);
});
