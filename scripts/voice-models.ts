import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { access, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const release = 'https://github.com/k2-fsa/sherpa-onnx/releases/download';
export const voiceDownloads = [
  {
    name: 'whisper.tar.bz2',
    url: `${release}/asr-models/sherpa-onnx-whisper-base.tar.bz2`,
    sha256: '911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de',
    max: 600_000_000,
  },
  {
    name: 'piper.tar.bz2',
    url: `${release}/tts-models/vits-piper-it_IT-paola-medium.tar.bz2`,
    sha256: '7541f75778afa164e44e34baaef63befad7698595df26a95ca944b63ef1a16b4',
    max: 150_000_000,
  },
  {
    name: 'silero_vad.onnx',
    url: `${release}/asr-models/silero_vad.onnx`,
    sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
    max: 10_000_000,
  },
];
export function checkVoiceDigest(actual: string, expected: string) {
  if (actual !== expected) throw new Error('Model checksum mismatch');
}
async function install(destination: string) {
  if (!isAbsolute(destination)) throw new Error('Use an absolute destination outside the repository');
  const parent = await realpath(dirname(destination));
  const repo = await realpath(fileURLToPath(new URL('../', import.meta.url)));
  const rel = relative(repo, parent);
  if (!rel || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel)))
    throw new Error('Models must stay outside the repository');
  const target = join(parent, basename(destination));
  try {
    await access(target);
    throw new Error('Destination already exists');
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
  const temp = await mkdtemp(join(parent, '.hub-voice-'));
  try {
    for (const model of voiceDownloads) {
      const response = await fetch(model.url, { signal: AbortSignal.timeout(600_000) });
      if (!response.ok || !response.body) throw new Error('Model download failed');
      let size = 0;
      const hash = createHash('sha256');
      const validate = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          size += chunk.length;
          if (size > model.max) {
            done(new Error('Model download too large'));
            return;
          }
          hash.update(chunk);
          done(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(response.body),
        validate,
        createWriteStream(join(temp, model.name), { flags: 'wx', mode: 0o600 }),
      );
      checkVoiceDigest(hash.digest('hex'), model.sha256);
      if (model.name.endsWith('.tar.bz2')) {
        await promisify(execFile)('tar', [
          '-xjf',
          join(temp, model.name),
          '-C',
          temp,
          '--no-same-owner',
          '--no-same-permissions',
        ]);
        await rm(join(temp, model.name));
      }
    }
    await rename(temp, target);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 2 && args[0] === '--apply' && args[1]) {
    try {
      await install(args[1]);
      process.stdout.write('Voice models installed. Enable voice manually in local configuration.\n');
    } catch {
      process.stderr.write('Voice model installation failed. Check destination, network and release checksums.\n');
      process.exitCode = 1;
    }
  } else {
    process.stdout.write(
      'Usage: pnpm voice:models --apply /absolute/external/destination\nExplicit download: Whisper base int8, Piper Italian Paola medium, Silero VAD. Requires tar. Destination must not exist.\n',
    );
    if (args.length && args[0] !== '--help') process.exitCode = 1;
  }
}
