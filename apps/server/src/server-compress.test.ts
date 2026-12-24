import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';

process.env.NODE_ENV = 'test';
const SCRIPT = 'console.log("the same line, many times");\n'.repeat(200);

function serverFixture(t: { after: (fn: () => unknown) => void }) {
  const webRoot = mkdtempSync(join(tmpdir(), 'hub-compress-'));
  mkdirSync(join(webRoot, 'assets'));
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>Hub app</title>');
  writeFileSync(join(webRoot, 'assets', 'entry-AbCd123_.js'), SCRIPT);
  writeFileSync(join(webRoot, 'assets', 'font-AbCd123_.woff2'), randomBytes(4096));
  const app = buildServer({ dbPath: ':memory:', webRoot, deps: { run: createFakeDesktop() } });
  t.after(() => app.close());
  t.after(() => rmSync(webRoot, { recursive: true, force: true }));
  return app;
}

void test('the API answers compressed, with the same content, to who accepts it', async (t) => {
  const app = serverFixture(t);
  const plain = await app.inject('/trpc/registry.list');
  assert.equal(plain.headers['content-encoding'], undefined);
  const packed = await app.inject({ url: '/trpc/registry.list', headers: { 'accept-encoding': 'gzip' } });
  assert.equal(packed.headers['content-encoding'], 'gzip');
  assert.match(String(packed.headers.vary), /accept-encoding/i);
  assert.deepEqual(JSON.parse(gunzipSync(packed.rawPayload).toString()), plain.json());
  assert.ok(packed.rawPayload.length < plain.rawPayload.length / 3);
});

void test('the built app is compressed, fonts and page routes keep working', async (t) => {
  const app = serverFixture(t);
  const headers = { 'accept-encoding': 'gzip, br' };
  const script = await app.inject({ url: '/assets/entry-AbCd123_.js', headers });
  assert.equal(script.headers['content-encoding'], 'br');
  assert.equal(brotliDecompressSync(script.rawPayload).toString(), SCRIPT);
  assert.match(String(script.headers['cache-control']), /immutable/);
  const font = await app.inject({ url: '/assets/font-AbCd123_.woff2', headers });
  assert.equal(font.headers['content-encoding'], undefined);
  assert.equal(font.rawPayload.length, 4096);
  assert.match((await app.inject('/desk')).body, /Hub app/);
});

void test('a compressed request body is never unpacked, and other routes answer as before', async (t) => {
  const app = serverFixture(t);
  const refused = await app.inject({
    method: 'POST',
    url: '/trpc/notes.add',
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    payload: gzipSync(JSON.stringify({ text: 'x'.repeat(100_000) })),
  });
  assert.ok(refused.statusCode >= 400, String(refused.statusCode));
  const upload = await app.inject({
    method: 'POST',
    url: '/files',
    headers: { 'content-type': 'multipart/form-data; boundary=hub-file' },
    payload: `--hub-file\r\nContent-Disposition: form-data; name="file"; filename="example.txt"\r\nContent-Type: text/plain\r\n\r\n${SCRIPT}\r\n--hub-file--\r\n`,
  });
  assert.equal(upload.statusCode, 200);
  const { fileId } = upload.json<{ fileId: string }>();
  const file = await app.inject({ url: `/files/${fileId}`, headers: { 'accept-encoding': 'gzip' } });
  assert.equal(file.headers['content-encoding'], undefined);
  assert.equal(file.body, SCRIPT);
});
