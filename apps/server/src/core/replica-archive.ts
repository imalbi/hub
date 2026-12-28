import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import { createGunzip, createGzip } from 'node:zlib';
import { z } from 'zod';

export const REPLICA_MAGIC = Buffer.from('HUBREP1\0', 'ascii');
export const MAX_MANIFEST_BYTES = 1_048_576;
export const DEFAULT_MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
export const TIMESTAMP_FOLDER = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/;

export const replicaFileEntrySchema = z.strictObject({
  name: z.string().regex(/^(hub\.db|modules\/[a-z][a-z\d-]{0,39}\.db)$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().positive(),
  dataVersion: z.number().int().nonnegative(),
});

export const replicaManifestSchema = z
  .strictObject({
    version: z.literal(1),
    generatedAt: z.number().int().nonnegative(),
    files: z.array(replicaFileEntrySchema).min(1),
  })
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    let hasCore = false;
    for (const file of manifest.files) {
      if (file.name === 'hub.db') hasCore = true;
      if (seen.has(file.name)) {
        ctx.addIssue({ code: 'custom', message: `Duplicate file entry: ${file.name}` });
      }
      seen.add(file.name);
    }
    if (!hasCore) {
      ctx.addIssue({ code: 'custom', message: 'Manifest must include hub.db' });
    }
  });

export type ReplicaFileEntry = z.infer<typeof replicaFileEntrySchema>;
export type ReplicaManifest = z.infer<typeof replicaManifestSchema>;
/** `at` is when the newest copy was written; `checkedAt` is the last time it was confirmed equal to the server (a pull or a matching manifest check), never before `at`. */
export type ReplicaState = { at: number | null; copies: number; checkedAt: number | null };

function sortManifestFiles(files: readonly ReplicaFileEntry[]): ReplicaFileEntry[] {
  return [...files].toSorted((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
}

export function manifestsMatch(a: ReplicaManifest, b: ReplicaManifest): boolean {
  if (a.files.length !== b.files.length) return false;
  const left = sortManifestFiles(a.files);
  const right = sortManifestFiles(b.files);
  return left.every((entry, i) => {
    const other = right[i];
    return other !== undefined && entry.name === other.name && entry.sha256 === other.sha256;
  });
}

export function manifestDigest(manifest: ReplicaManifest): string {
  const hash = createHash('sha256');
  const pairs = sortManifestFiles(manifest.files).map((entry) => [entry.name, entry.sha256]);
  hash.update(JSON.stringify(pairs));
  return hash.digest('hex');
}

async function writeChunk(stream: NodeJS.WritableStream, chunk: Buffer): Promise<void> {
  if (stream.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Stream closed before write finished'));
    };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
      stream.off('close', onClose);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
    stream.once('close', onClose);
  });
}

export function createReplicaArchiveStream(manifest: ReplicaManifest, dir: string, onDone?: () => void): Readable {
  const gzip = createGzip();
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    onDone?.();
  };
  gzip.once('close', finish);
  gzip.once('end', finish);
  gzip.once('error', finish);

  const valid = replicaManifestSchema.parse(manifest);
  const manifestBuf = Buffer.from(JSON.stringify(valid), 'utf8');
  if (manifestBuf.byteLength > MAX_MANIFEST_BYTES) {
    queueMicrotask(() => gzip.destroy(new Error('Manifest exceeds maximum byte size')));
    return gzip;
  }

  const pump = async () => {
    const header = Buffer.allocUnsafe(REPLICA_MAGIC.byteLength + 4);
    REPLICA_MAGIC.copy(header, 0);
    header.writeUInt32BE(manifestBuf.byteLength, REPLICA_MAGIC.byteLength);
    await writeChunk(gzip, header);
    await writeChunk(gzip, manifestBuf);

    for (const file of valid.files) {
      let written = 0;
      const src = createReadStream(join(dir, file.name));
      try {
        for await (const chunk of src) {
          if (gzip.destroyed) {
            src.destroy();
            return;
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          written += buf.byteLength;
          if (written > file.bytes) {
            throw new Error(`File ${file.name} exceeds manifest byte length`);
          }
          await writeChunk(gzip, buf);
        }
      } finally {
        if (!src.destroyed) src.destroy();
      }
      if (written !== file.bytes) {
        throw new Error(`File ${file.name} byte length mismatch`);
      }
    }
    gzip.end();
  };

  void pump().catch((err: unknown) => {
    const error = err instanceof Error ? err : new Error(String(err));
    if (!gzip.destroyed) gzip.destroy(error);
  });

  return gzip;
}

function createDecompressedReader(stream: Readable, maxBytes: number) {
  const iterator: AsyncIterator<Buffer> = stream[Symbol.asyncIterator]();
  let buffer: Buffer = Buffer.alloc(0);
  let eof = false;
  let totalBytes = 0;

  async function pullChunk(): Promise<boolean> {
    if (eof) return false;
    const step = await iterator.next();
    if (step.done) {
      eof = true;
      return false;
    }
    const chunk = Buffer.isBuffer(step.value) ? step.value : Buffer.from(step.value);
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      throw new Error('Replica archive exceeds maximum decompressed size');
    }
    if (chunk.byteLength > 0) {
      buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk]);
    }
    return true;
  }

  async function readExact(bytes: number): Promise<Buffer> {
    while (buffer.byteLength < bytes) {
      if (!(await pullChunk())) {
        throw new Error('Unexpected end of replica archive');
      }
    }
    const out = buffer.subarray(0, bytes);
    buffer = buffer.subarray(bytes);
    return out;
  }

  async function pipeExact(bytes: number, onChunk: (chunk: Buffer) => Promise<void>): Promise<void> {
    let remaining = bytes;
    while (remaining > 0) {
      if (buffer.byteLength === 0) {
        if (!(await pullChunk())) {
          throw new Error('Unexpected end of replica archive');
        }
        continue;
      }
      const take = Math.min(remaining, buffer.byteLength);
      const slice = buffer.subarray(0, take);
      buffer = buffer.subarray(take);
      remaining -= take;
      await onChunk(slice);
    }
  }

  async function assertEof(): Promise<void> {
    if (buffer.byteLength > 0) {
      throw new Error('Trailing data in replica archive');
    }
    while (await pullChunk()) {
      if (buffer.byteLength > 0) {
        throw new Error('Trailing data in replica archive');
      }
    }
  }

  async function close(): Promise<void> {
    if (!stream.destroyed) stream.destroy();
    await iterator.return?.();
  }

  return {
    getTotalBytes: () => totalBytes,
    readExact,
    pipeExact,
    assertEof,
    close,
  };
}

export async function extractReplicaArchive(
  input: Readable,
  destDir: string,
  options: { maxBytes?: number } = {},
): Promise<{ manifest: ReplicaManifest; totalBytes: number }> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const gunzip = createGunzip();
  const forwardError = (err: Error) => {
    if (!gunzip.destroyed) gunzip.destroy(err);
  };
  input.once('error', forwardError);
  input.pipe(gunzip);

  const reader = createDecompressedReader(gunzip, maxBytes);
  try {
    const magic = await reader.readExact(REPLICA_MAGIC.byteLength);
    if (!magic.equals(REPLICA_MAGIC)) {
      throw new Error('Invalid replica archive header');
    }

    const lenBuf = await reader.readExact(4);
    const manifestLen = lenBuf.readUInt32BE(0);
    if (manifestLen === 0 || manifestLen > MAX_MANIFEST_BYTES) {
      throw new Error('Invalid replica manifest length');
    }

    const manifestBuf = await reader.readExact(manifestLen);
    const rawManifest: unknown = JSON.parse(manifestBuf.toString('utf8'));
    const manifest = replicaManifestSchema.parse(rawManifest);

    for (const file of manifest.files) {
      const targetPath = join(destDir, file.name);
      await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
      const hash = createHash('sha256');
      const handle = await open(targetPath, 'w', 0o600);
      try {
        await reader.pipeExact(file.bytes, async (chunk) => {
          hash.update(chunk);
          let offset = 0;
          while (offset < chunk.byteLength) {
            const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
            if (bytesWritten <= 0) throw new Error('Short write extracting replica file');
            offset += bytesWritten;
          }
        });
      } finally {
        await handle.close();
      }
      if (hash.digest('hex') !== file.sha256) {
        throw new Error(`Checksum mismatch for ${file.name}`);
      }
    }

    await reader.assertEof();
    return { manifest, totalBytes: reader.getTotalBytes() };
  } finally {
    input.off('error', forwardError);
    if (!input.destroyed) input.destroy();
    await reader.close();
  }
}

export async function verifyReplicaDatabases(dir: string, manifest: ReplicaManifest): Promise<void> {
  for (const file of manifest.files) {
    const target = join(dir, file.name);
    const entry = await lstat(target);
    if (!entry.isFile() || entry.size === 0) {
      throw new Error('Replica database missing or empty');
    }
    const handle = new DatabaseSync(target, { readOnly: true });
    try {
      const rows = handle.prepare('PRAGMA integrity_check').all();
      if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') {
        throw new Error('Replica database integrity check failed');
      }
    } finally {
      handle.close();
    }
  }
}
