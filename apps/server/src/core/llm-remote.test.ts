import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { openDb } from '../db/index.ts';
import { peers } from '../db/schema.ts';
import {
  createRemoteLlmFetch,
  LLM_ALLOWLIST,
  MAX_LLM_BODY_BYTES,
  probeLocalLlm,
  validateLlmFetchRequest,
} from './llm-remote.ts';
import { createNodeHub, type NodeSocket } from './node-hub.ts';
import { NODE_PROTOCOL } from './node-protocol.ts';
import { strataModelsUrl, strataUrl } from './llm-http.ts';

class FakeNodeSocket extends EventEmitter implements NodeSocket {
  readyState = 1;
  readonly sent: string[] = [];

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }

  receive(frame: unknown) {
    this.emit('message', JSON.stringify(frame), false);
  }
}

function setupHubWithPeer(t: test.TestContext, capabilities: string[]) {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const now = new Date();
  db.insert(peers)
    .values({
      nodeId: 'pc-main',
      name: 'PC',
      role: 'secondary',
      tokenHash: 'hash-llm-remote',
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
      lastSeenAt: now,
    })
    .run();

  const hub = createNodeHub({ db, role: 'primary', hubVersion: '1.0.0', buildId: 'abc' });
  t.after(() => hub.close());

  const sock = new FakeNodeSocket();
  hub.attach({ peerId: 1, nodeId: 'pc-main', expiresAt: now.getTime() + 86_400_000 }, sock);
  sock.receive({
    t: 'hello',
    nodeId: 'pc-main',
    protocol: NODE_PROTOCOL,
    hubVersion: '1.0.0',
    buildId: 'abc',
    nowMs: Date.now(),
    role: 'secondary',
    capabilities,
    modules: [],
  });
  return { hub, sock };
}

void test('validateLlmFetchRequest accepts only the 2 engine URLs and refuses non-allowlisted URLs, methods, and >1 MiB bodies', () => {
  assert.deepEqual([...LLM_ALLOWLIST.keys()], [strataUrl, strataModelsUrl]);
  for (const url of [strataUrl, strataModelsUrl]) {
    assert.equal(validateLlmFetchRequest({ url, method: 'POST', body: '{}' }).ok, true);
    assert.equal(validateLlmFetchRequest({ url, method: 'GET' }).ok, true);
  }

  assert.deepEqual(validateLlmFetchRequest({ url: 'http://127.0.0.1:11434/api/chat', method: 'POST' }), {
    ok: false,
    code: 'FORBIDDEN',
    message: 'LLM URL not allowed',
  });
  assert.deepEqual(validateLlmFetchRequest({ url: `${strataUrl}?extra=1`, method: 'POST' }), {
    ok: false,
    code: 'FORBIDDEN',
    message: 'LLM URL not allowed',
  });
  assert.deepEqual(validateLlmFetchRequest({ url: 'http://localhost:8080/v1/chat/completions', method: 'POST' }), {
    ok: false,
    code: 'FORBIDDEN',
    message: 'LLM URL not allowed',
  });
  assert.deepEqual(validateLlmFetchRequest({ url: strataUrl, method: 'DELETE' }), {
    ok: false,
    code: 'BAD_REQUEST',
    message: 'LLM method not allowed',
  });

  const exactMax = 'a'.repeat(MAX_LLM_BODY_BYTES);
  assert.equal(validateLlmFetchRequest({ url: strataUrl, method: 'POST', body: exactMax }).ok, true);

  const overBytesUtf8 = 'é'.repeat(MAX_LLM_BODY_BYTES / 2 + 1);
  assert.deepEqual(validateLlmFetchRequest({ url: strataUrl, method: 'POST', body: overBytesUtf8 }), {
    ok: false,
    code: 'PAYLOAD_TOO_LARGE',
    message: 'LLM request body too large',
  });
});

void test('createRemoteLlmFetch passes non-LLM URLs to baseFetch untouched', async (t) => {
  const { hub } = setupHubWithPeer(t, []);
  const calls: Array<{ url: string; headers: RequestInit['headers'] | undefined }> = [];
  const baseFetch: typeof fetch = async (input, init) => {
    calls.push({ url: typeof input === 'string' ? input : '', headers: init?.headers });
    return Response.json({ external: true });
  };

  const remoteFetch = createRemoteLlmFetch(hub, baseFetch);
  const res = await remoteFetch('https://example.test/api', {
    method: 'POST',
    headers: { authorization: 'Bearer keep-me', 'content-type': 'application/json' },
    body: '{"hello":"world"}',
  });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { external: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://example.test/api');
  assert.deepEqual(calls[0]?.headers, { authorization: 'Bearer keep-me', 'content-type': 'application/json' });
});

void test('createRemoteLlmFetch throws Peer node offline when no peer advertises local-llm', async (t) => {
  const { hub } = setupHubWithPeer(t, ['desktop']);
  let baseCalled = false;
  const remoteFetch = createRemoteLlmFetch(hub, async () => {
    baseCalled = true;
    return Response.json({});
  });

  await assert.rejects(
    () => remoteFetch(strataUrl, { method: 'POST', body: '{}' }),
    (err: unknown) =>
      err instanceof TRPCError && err.code === 'PRECONDITION_FAILED' && err.message === 'Peer node offline',
  );
  assert.equal(baseCalled, false);
});

void test('createRemoteLlmFetch forwards only content-type, logs without bodies, and propagates AbortSignal', async (t) => {
  const { hub, sock } = setupHubWithPeer(t, ['local-llm']);
  const logs: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  const remoteFetch = createRemoteLlmFetch(
    hub,
    async () => {
      throw new Error('baseFetch should not be called');
    },
    {
      info: (obj, msg) => logs.push({ obj, msg }),
      warn: (obj, msg) => logs.push({ obj, msg }),
    },
  );

  const secretPrompt = 'CONFIDENTIAL_MAIL_TEXT';
  const secretReply = 'CONFIDENTIAL_LLM_REPLY';

  const pendingRes = remoteFetch(strataUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer should-not-forward',
      'X-Custom': 'drop',
    },
    body: JSON.stringify({ prompt: secretPrompt }),
  });
  await sleep(0);

  const sentFrame = z.record(z.string(), z.unknown()).parse(JSON.parse(sock.sent[0] ?? '{}'));
  assert.equal(sentFrame.t, 'llm-fetch');
  assert.equal(sentFrame.url, strataUrl);
  assert.equal(sentFrame.method, 'POST');
  assert.equal(sentFrame.contentType, 'application/json');
  assert.equal(Object.hasOwn(sentFrame, 'headers'), false);
  assert.equal(typeof sentFrame.reqId, 'string');

  sock.receive({
    t: 'llm-res',
    reqId: sentFrame.reqId,
    ok: true,
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ reply: secretReply }),
  });

  const response = await pendingRes;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.deepEqual(await response.json(), { reply: secretReply });

  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.obj.urlName, 'strataUrl');
  assert.equal(logs[0]?.obj.status, 200);
  assert.equal(typeof logs[0]?.obj.durationMs, 'number');
  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes(secretPrompt), false);
  assert.equal(serializedLogs.includes(secretReply), false);

  const ac = new AbortController();
  const abortedCall = remoteFetch(strataModelsUrl, { method: 'GET', signal: ac.signal });
  await sleep(0);
  const abortFrame = z.record(z.string(), z.unknown()).parse(JSON.parse(sock.sent[1] ?? '{}'));
  assert.equal(abortFrame.t, 'llm-fetch');
  ac.abort(new Error('caller cancelled'));
  await assert.rejects(() => abortedCall, /caller cancelled/);
  assert.deepEqual(JSON.parse(sock.sent[2] ?? '{}'), { t: 'cancel', reqId: abortFrame.reqId });
});

void test('probeLocalLlm probes only /v1/models and returns false when only /api/tags answers, on error, or on timeout', async () => {
  assert.equal(
    await probeLocalLlm(async (url) => {
      if (url === strataModelsUrl) return new Response('{}', { status: 200 });
      return new Response('', { status: 500 });
    }),
    true,
  );

  const probed: string[] = [];
  assert.equal(
    await probeLocalLlm(async (url) => {
      const target = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      probed.push(target);
      if (target.endsWith('/api/tags')) return new Response('{}', { status: 200 });
      throw new Error('ECONNREFUSED');
    }),
    false,
  );
  assert.deepEqual(probed, [strataModelsUrl]);

  assert.equal(await probeLocalLlm(async () => new Response('', { status: 503 })), false);

  assert.equal(
    await probeLocalLlm(async (_url, init) => {
      await sleep(200, undefined, { signal: init?.signal ?? undefined });
      return new Response('{}', { status: 200 });
    }, 30),
    false,
  );
});
