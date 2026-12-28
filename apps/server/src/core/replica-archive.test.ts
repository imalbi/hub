import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  REPLICA_MAGIC,
  createReplicaArchiveStream,
  extractReplicaArchive,
  manifestDigest,
  manifestsMatch,
  replicaManifestSchema,
  type ReplicaManifest,
} from './replica-archive.ts';

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function packRawArchive(manifest: unknown, payloads: readonly Buffer[]): Buffer {
  const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
  const header = Buffer.allocUnsafe(REPLICA_MAGIC.byteLength + 4);
  REPLICA_MAGIC.copy(header, 0);
  header.writeUInt32BE(manifestBuf.byteLength, REPLICA_MAGIC.byteLength);
  return gzipSync(Buffer.concat([header, manifestBuf, ...payloads]));
}

async function readStreamBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

void test('replica archive roundtrips multi-file snapshot and calls onDone once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-archive-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const srcDir = join(root, 'src');
  const dstDir = join(root, 'dst');
  await mkdir(join(srcDir, 'modules'), { recursive: true });
  await mkdir(dstDir, { recursive: true });

  const hubData = Buffer.from('SQLite format 3\0core-db-contents');
  const notesData = Buffer.from('SQLite format 3\0notes-db-contents');
  await writeFile(join(srcDir, 'hub.db'), hubData);
  await writeFile(join(srcDir, 'modules', 'notes.db'), notesData);

  const manifest: ReplicaManifest = {
    version: 1,
    generatedAt: 1_700_000_000_000,
    files: [
      { name: 'hub.db', sha256: sha256Hex(hubData), bytes: hubData.byteLength, dataVersion: 1 },
      { name: 'modules/notes.db', sha256: sha256Hex(notesData), bytes: notesData.byteLength, dataVersion: 3 },
    ],
  };

  let doneCount = 0;
  const archive = createReplicaArchiveStream(manifest, srcDir, () => {
    doneCount += 1;
  });
  const packed = await readStreamBuffer(archive);
  assert.equal(doneCount, 1);

  const extracted = await extractReplicaArchive(Readable.from(packed), dstDir);
  assert.deepEqual(extracted.manifest, manifest);
  assert.deepEqual(await readFile(join(dstDir, 'hub.db')), hubData);
  assert.deepEqual(await readFile(join(dstDir, 'modules', 'notes.db')), notesData);
});

void test('replica archive rejects tampered magic, manifest, payload, gzip bytes, truncation, and trailing data', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hub-archive-bad-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const payload = Buffer.from('hello-database');
  const validManifest: ReplicaManifest = {
    version: 1,
    generatedAt: 100,
    files: [{ name: 'hub.db', sha256: sha256Hex(payload), bytes: payload.byteLength, dataVersion: 1 }],
  };

  // Bad magic
  const badMagic = gzipSync(Buffer.concat([Buffer.from('BADMAGC\0'), Buffer.from([0, 0, 0, 2]), Buffer.from('{}')]));
  await assert.rejects(() => extractReplicaArchive(Readable.from(badMagic), join(root, 'd1')), /header/);

  // Tampered payload (SHA-256 mismatch)
  const tamperedPayload = packRawArchive(validManifest, [Buffer.from('hello-tampered')]);
  await assert.rejects(() => extractReplicaArchive(Readable.from(tamperedPayload), join(root, 'd2')), /Checksum/);

  // Tampered gzip bytes
  const validGz = packRawArchive(validManifest, [payload]);
  const corruptedGz = Buffer.from(validGz);
  corruptedGz[corruptedGz.byteLength - 4] ^= 0xff;
  await assert.rejects(() => extractReplicaArchive(Readable.from(corruptedGz), join(root, 'd3')));

  // Truncated payload
  const truncated = packRawArchive(validManifest, [payload.subarray(0, 4)]);
  await assert.rejects(() => extractReplicaArchive(Readable.from(truncated), join(root, 'd4')), /Unexpected end/);

  // Trailing garbage after payload
  const trailing = packRawArchive(validManifest, [payload, Buffer.from('extra')]);
  await assert.rejects(() => extractReplicaArchive(Readable.from(trailing), join(root, 'd5')), /Trailing data/);

  // Duplicate manifest names
  const dup = packRawArchive(
    {
      version: 1,
      generatedAt: 100,
      files: [
        { name: 'hub.db', sha256: sha256Hex(payload), bytes: payload.byteLength, dataVersion: 1 },
        { name: 'hub.db', sha256: sha256Hex(payload), bytes: payload.byteLength, dataVersion: 1 },
      ],
    },
    [payload, payload],
  );
  await assert.rejects(() => extractReplicaArchive(Readable.from(dup), join(root, 'd6')), /Duplicate/);

  // Path traversal name
  assert.throws(() =>
    replicaManifestSchema.parse({
      version: 1,
      generatedAt: 100,
      files: [{ name: '../config.local.json', sha256: sha256Hex(payload), bytes: payload.byteLength, dataVersion: 1 }],
    }),
  );

  // Zip-bomb / maxBytes cap
  await assert.rejects(
    () => extractReplicaArchive(Readable.from(validGz), join(root, 'd7'), { maxBytes: 10 }),
    /maximum decompressed size/,
  );
});

void test('manifestsMatch compares sorted file sets by name and sha256 only', () => {
  const a: ReplicaManifest = {
    version: 1,
    generatedAt: 1,
    files: [
      { name: 'modules/notes.db', sha256: 'b'.repeat(64), bytes: 10, dataVersion: 2 },
      { name: 'hub.db', sha256: 'a'.repeat(64), bytes: 20, dataVersion: 1 },
    ],
  };
  const b: ReplicaManifest = {
    version: 1,
    generatedAt: 999,
    files: [
      { name: 'hub.db', sha256: 'a'.repeat(64), bytes: 20, dataVersion: 9 },
      { name: 'modules/notes.db', sha256: 'b'.repeat(64), bytes: 10, dataVersion: 8 },
    ],
  };
  assert.equal(manifestsMatch(a, b), true);
  assert.equal(
    manifestsMatch(a, {
      ...b,
      files: [
        { name: 'hub.db', sha256: 'c'.repeat(64), bytes: 20, dataVersion: 9 },
        { name: 'modules/notes.db', sha256: 'b'.repeat(64), bytes: 10, dataVersion: 8 },
      ],
    }),
    false,
  );
});

void test('manifestDigest follows the names and checksums only', { timeout: 5_000 }, () => {
  const file = (name: string, sha: string, bytes = 1) => ({ name, sha256: sha.repeat(64), bytes, dataVersion: bytes });
  const manifest = (generatedAt: number, ...files: ReplicaManifest['files']): ReplicaManifest => ({
    version: 1,
    generatedAt,
    files,
  });
  const core = file('hub.db', 'a');
  const extra = file('modules/x.db', 'b');
  const digest = manifestDigest(manifest(1, core, extra));
  assert.match(digest, /^[\w+/=-]{20,128}$/);
  assert.equal(manifestDigest(manifest(2, file('modules/x.db', 'b', 9), core)), digest);
  for (const other of [
    manifest(1, core),
    manifest(1, core, file('modules/x.db', 'c')),
    manifest(1, core, file('modules/y.db', 'b')),
    manifest(1, file('hub.db', 'b'), file('modules/x.db', 'a')),
  ]) {
    assert.notEqual(manifestDigest(other), digest);
  }
});
