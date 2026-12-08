import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { newToken } from './core/auth.ts';
import { emptyConfig } from './core/config.ts';
import { resolveHostTokenPath, writeHostTokenFile } from './core/host-token.ts';
import { defineModule } from './core/module.ts';
import { router } from './core/trpc.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';

process.env.NODE_ENV = 'test';

const envelope = z.object({ result: z.object({ data: z.unknown() }).optional() });

const probeModule = defineModule({
  name: 'probe',
  create: () => ({
    router: router({}),
    routes: (scope) => {
      scope.get('/ping', () => ({ ok: true }));
    },
  }),
});

function mcpInitHeaders() {
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
}

const mcpInitBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
});

function multipartUpload(content: string) {
  const form = new FormData();
  form.set('file', new Blob([content], { type: 'text/plain' }), 'probe.txt');
  return form;
}

function connectWs(port: number, token?: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/trpc?connectionParams=1`, {
    headers: { Origin: 'http://127.0.0.1:5173' },
  });
  const messages: unknown[] = [];
  ws.addEventListener('message', (event) => messages.push(JSON.parse(String(event.data))));
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ method: 'connectionParams', data: token ? { token } : null }));
    ws.send(JSON.stringify({ id: 1, method: 'subscription', params: { path: 'media.onState' } }));
  });
  const until = async (done: () => boolean) => {
    for (let waited = 0; !done() && waited < 2000; waited += 20) await new Promise((r) => setTimeout(r, 20));
    assert.ok(done(), `condition not met, got ${JSON.stringify(messages)}`);
  };
  return { messages, until, close: () => ws.close() };
}

const wsErrorCode = (message: unknown) =>
  z.object({ error: z.object({ data: z.object({ code: z.string() }) }) }).safeParse(message).data?.error.data.code;

void test('trustLoopback: false rejects unauthenticated loopback across tRPC, WS, /files, /m/*, /mcp and accepts hostToken on real 127.0.0.1', async (t) => {
  const hostToken = newToken();
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), testModules: [probeModule] },
    config: { ...emptyConfig, server: { ...emptyConfig.server, trustLoopback: false } },
    hostToken,
  });
  t.after(() => app.close());

  const port = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = { authorization: `Bearer ${hostToken}` };

  // Without a token, real 127.0.0.1 is anonymous and refused everywhere.
  assert.equal((await fetch(`${baseUrl}/trpc/health`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/files/missing`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/files`, { method: 'POST', body: multipartUpload('hi') })).status, 401);
  assert.equal((await fetch(`${baseUrl}/m/probe/ping`)).status, 401);
  assert.equal(
    (await fetch(`${baseUrl}/mcp`, { method: 'POST', headers: mcpInitHeaders(), body: mcpInitBody })).status,
    401,
  );
  assert.equal(
    (
      await fetch(`${baseUrl}/trpc/pairing.createCode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'owner-desk' }),
      })
    ).status,
    401,
  );

  const anonWs = connectWs(port);
  await anonWs.until(() => anonWs.messages.some((m) => wsErrorCode(m) === 'UNAUTHORIZED'));
  anonWs.close();

  // With hostToken on real 127.0.0.1, all surfaces succeed and owner-desk/node createCode return 6-digit codes.
  assert.equal((await fetch(`${baseUrl}/trpc/health`, { headers: authHeaders })).status, 200);

  const hostWs = connectWs(port, hostToken);
  await hostWs.until(() => hostWs.messages.some((m) => JSON.stringify(m).includes('"type":"data"')));
  assert.ok(!hostWs.messages.some((m) => wsErrorCode(m)));
  hostWs.close();

  const uploadRes = await fetch(`${baseUrl}/files`, {
    method: 'POST',
    headers: authHeaders,
    body: multipartUpload('host-secret-file'),
  });
  assert.equal(uploadRes.status, 200);
  const { fileId } = z.object({ fileId: z.string() }).parse(await uploadRes.json());
  const downloadRes = await fetch(`${baseUrl}/files/${fileId}`, { headers: authHeaders });
  assert.equal(downloadRes.status, 200);
  assert.equal(await downloadRes.text(), 'host-secret-file');

  const modRes = await fetch(`${baseUrl}/m/probe/ping`, { headers: authHeaders });
  assert.equal(modRes.status, 200);
  assert.deepEqual(await modRes.json(), { ok: true });

  const mcpRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { ...mcpInitHeaders(), ...authHeaders },
    body: mcpInitBody,
  });
  assert.equal(mcpRes.status, 200);

  for (const scope of ['owner-desk', 'node'] as const) {
    const codeRes = await fetch(`${baseUrl}/trpc/pairing.createCode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({ scope }),
    });
    assert.equal(codeRes.status, 200);
    const created = z
      .object({ code: z.string(), scope: z.string() })
      .parse(envelope.parse(await codeRes.json()).result?.data);
    assert.match(created.code, /^\d{6}$/);
    assert.equal(created.scope, scope);
  }
});

void test('hostToken from a non-loopback peer resolves to anonymous even with trustLoopback: false or true', async (t) => {
  for (const trustLoopback of [false, true]) {
    const hostToken = newToken();
    const app = buildServer({
      dbPath: ':memory:',
      deps: { run: createFakeDesktop(), testModules: [probeModule] },
      config: { ...emptyConfig, server: { ...emptyConfig.server, trustLoopback } },
      hostToken,
    });
    t.after(() => app.close());

    const remoteHeaders = { authorization: `Bearer ${hostToken}` };
    const sessionRes = await app.inject({
      method: 'GET',
      url: '/trpc/pairing.session',
      remoteAddress: '192.0.2.10',
      headers: remoteHeaders,
    });
    assert.equal(sessionRes.statusCode, 200);
    assert.deepEqual(envelope.parse(sessionRes.json()).result?.data, { kind: 'anonymous' });

    assert.equal(
      (await app.inject({ method: 'GET', url: '/trpc/health', remoteAddress: '192.0.2.10', headers: remoteHeaders }))
        .statusCode,
      401,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: '/files/missing', remoteAddress: '192.0.2.10', headers: remoteHeaders }))
        .statusCode,
      401,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: '/m/probe/ping', remoteAddress: '192.0.2.10', headers: remoteHeaders }))
        .statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/mcp',
          remoteAddress: '192.0.2.10',
          headers: { ...mcpInitHeaders(), ...remoteHeaders },
          payload: mcpInitBody,
        })
      ).statusCode,
      401,
    );
  }
});

void test('with trustLoopback: false, paired owner-desk reaches owner procedures and deck does not', async (t) => {
  const hostToken = newToken();
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop() },
    config: { ...emptyConfig, server: { ...emptyConfig.server, trustLoopback: false } },
    hostToken,
  });
  t.after(() => app.close());

  async function pairWithHost(scope: 'owner-desk' | 'deck') {
    const createRes = await app.inject({
      method: 'POST',
      url: '/trpc/pairing.createCode',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
      payload: JSON.stringify({ scope }),
    });
    assert.equal(createRes.statusCode, 200);
    const { code } = z.object({ code: z.string() }).parse(envelope.parse(createRes.json()).result?.data);
    const redeemRes = await app.inject({
      method: 'POST',
      url: '/trpc/pairing.redeem',
      remoteAddress: '192.0.2.25',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ code, deviceName: `Test ${scope}` }),
    });
    assert.equal(redeemRes.statusCode, 200);
    return z.object({ token: z.string() }).parse(envelope.parse(redeemRes.json()).result?.data).token;
  }

  const ownerToken = await pairWithHost('owner-desk');
  const deckToken = await pairWithHost('deck');

  // owner-desk device token reaches protected and owner procedures, but not host-only scopes.
  assert.equal(
    (await app.inject({ method: 'GET', url: '/trpc/health', headers: { authorization: `Bearer ${ownerToken}` } }))
      .statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/trpc/pairing.createCode',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
        payload: JSON.stringify({ scope: 'deck' }),
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/trpc/pairing.createCode',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
        payload: JSON.stringify({ scope: 'owner-desk' }),
      })
    ).statusCode,
    403,
  );

  // deck device token reaches protected queries but is refused on owner procedures.
  assert.equal(
    (await app.inject({ method: 'GET', url: '/trpc/health', headers: { authorization: `Bearer ${deckToken}` } }))
      .statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/trpc/pairing.createCode',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${deckToken}` },
        payload: JSON.stringify({ scope: 'deck' }),
      })
    ).statusCode,
    403,
  );
});

void test('default trustLoopback: true allows loopback without a token', async (t) => {
  const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() } });
  t.after(() => app.close());
  assert.equal((await app.inject('/trpc/health')).statusCode, 200);
});

void test('writeHostTokenFile writes mode 0600 next to the db and overwrites on subsequent calls', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-host-token-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'hub.db');
  const tokenPath = resolveHostTokenPath(dbPath);
  await writeFile(tokenPath, 'stale', 'utf8');
  await chmod(tokenPath, 0o644);

  const first = newToken();
  assert.equal(await writeHostTokenFile(dbPath, first), tokenPath);
  const firstStat = await stat(tokenPath);
  assert.equal(firstStat.mode & 0o777, 0o600);

  const second = newToken();
  await writeHostTokenFile(dbPath, second);
  const { readFile } = await import('node:fs/promises');
  assert.equal(await readFile(tokenPath, 'utf8'), second);
});
