import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hubCall } from './hub-call.ts';

void test('hub:call reads with GET, writes only with --write, and sends the host token', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-call-'));
  await writeFile(join(dir, 'host.token'), 'fake-token\n');
  const seen: string[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += String(chunk)));
    request.on('end', () => {
      seen.push(`${request.method} ${request.url} ${request.headers.authorization} ${body}`);
      response.end('{"result":{}}');
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const env = { HUB_DB: join(dir, 'hub.db'), HUB_PORT: String(address.port) };

  await hubCall(['samsung.state'], env);
  await hubCall(['notes.list', '{"a":1}'], env);
  await hubCall(['samsung.setMuted', '{"muted":true}', '--write'], env);

  assert.deepEqual(seen, [
    'GET /trpc/samsung.state Bearer fake-token ',
    'GET /trpc/notes.list?input=%7B%22a%22%3A1%7D Bearer fake-token ',
    'POST /trpc/samsung.setMuted Bearer fake-token {"muted":true}',
  ]);
  await assert.rejects(() => hubCall(['../etc'], env), /Uso/);
});
