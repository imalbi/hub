import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { WebSocket as NodeWebSocket } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { emptyConfig, type Config } from './core/config.ts';
import { defineModule } from './core/module.ts';
import { NODE_PROTOCOL } from './core/node-protocol.ts';
import { writeNodeTokenFile } from './core/node-token-file.ts';
import { protectedProcedure, router } from './core/trpc.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';

process.env.NODE_ENV = 'test';

const trpcDataEnvelope = z.object({ result: z.object({ data: z.unknown().optional() }) });
const trpcErrorEnvelope = z.object({ error: z.object({ message: z.string(), data: z.object({ code: z.string() }) }) });
const nodesStateSchema = z.object({
  peers: z.array(z.object({ nodeId: z.string(), online: z.boolean() })),
});
const llmToolsBodySchema = z.object({
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).default([]),
});

async function listMcpToolNames(server: ReturnType<typeof buildServer>): Promise<string[]> {
  const client = new Client({ name: 'test-refused', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
    fetch: async (_input, init) => {
      const headers = Object.fromEntries(new Headers(init?.headers));
      const result = await server.inject({
        method: init?.method === 'POST' ? 'POST' : 'GET',
        url: '/mcp',
        headers,
        payload: typeof init?.body === 'string' ? init.body : undefined,
      });
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(result.headers)) {
        if (value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : String(value));
      }
      return new Response(result.body || null, { status: result.statusCode, headers: responseHeaders });
    },
  });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    return tools.map((tool) => tool.name);
  } finally {
    await client.close();
  }
}

async function waitForPeerOnline(
  primary: ReturnType<typeof buildServer>,
  nodeId: string,
  expected: boolean,
  timeoutMs = 3000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await primary.inject({ method: 'GET', url: '/trpc/nodes.state' });
    const state = nodesStateSchema.parse(trpcDataEnvelope.parse(res.json()).result.data);
    const peer = state.peers.find((item) => item.nodeId === nodeId);
    if (peer && peer.online === expected) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for peer ${nodeId} online=${String(expected)}`);
}

async function injectTrpc(
  target: ReturnType<typeof buildServer>,
  method: 'GET' | 'POST',
  path: string,
  input?: object,
) {
  const res = await target.inject({
    method,
    url:
      method === 'GET' && input ? `/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}` : `/trpc/${path}`,
    headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
    payload: method === 'POST' ? JSON.stringify(input ?? {}) : undefined,
  });
  const raw: unknown = res.json();
  if (res.statusCode === 200) {
    return { ok: true as const, status: res.statusCode, data: trpcDataEnvelope.parse(raw).result.data };
  }
  const err = trpcErrorEnvelope.parse(raw).error;
  return { ok: false as const, status: res.statusCode, code: err.data.code, message: err.message };
}

void test('denied remote actions are hidden from MCP and assistant, follow policy changes on reconnect, and stay enforced on PC', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-refused-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const primaryDb = join(dir, 'primary.db');
  const secondaryDb = join(dir, 'secondary.db');
  const tokenPath = join(dir, 'node.token');
  const nodeId = 'pc-refused';

  const hybridModule = defineModule({
    name: 'hybrid',
    create: () => ({
      router: router({
        localAct: protectedProcedure
          .meta({ label: 'Locale', description: 'Runs on primary' })
          .mutation(() => 'local-ok'),
        desktopDenied: protectedProcedure
          .meta({ label: 'Bloccata', description: 'Runs on desktop and denied', runsOn: 'capability:desktop' })
          .mutation(() => 'desktop-denied'),
        desktopAllowed: protectedProcedure
          .meta({ label: 'Permessa', description: 'Runs on desktop and allowed', runsOn: 'capability:desktop' })
          .mutation(() => 'desktop-allowed'),
      }),
    }),
  });

  const capturedToolsByTurn: string[][] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    const parsed = llmToolsBodySchema.parse(JSON.parse(bodyText));
    capturedToolsByTurn.push(parsed.tools.map((tool) => tool.function.name));
    return Response.json({ prompt_eval_count: 100, message: { content: 'Nessuna azione.' } });
  };

  const primaryConfig: Config = {
    ...emptyConfig,
    assistant: { ...emptyConfig.assistant, enabled: true, model: 'test-model', numCtx: 8192 },
    server: {
      ...emptyConfig.server,
      role: 'primary',
      wakeTargets: { pc: { mac: '00:00:5e:00:53:01', broadcast: '192.0.2.255' } },
    },
  };

  const bootstrap = buildServer({
    dbPath: primaryDb,
    deps: {
      run: async () => ({ stdout: '', stderr: '', code: 1 }),
      buildId: 'test-build',
      testModules: [hybridModule],
    },
    config: primaryConfig,
  });
  const codeRes = await injectTrpc(bootstrap, 'POST', 'pairing.createCode', { scope: 'node' });
  assert.equal(codeRes.ok, true);
  const code = z.object({ code: z.string() }).parse(codeRes.data).code;
  const redeemRes = await injectTrpc(bootstrap, 'POST', 'pairing.redeemNode', { code, nodeId, name: 'PC' });
  assert.equal(redeemRes.ok, true);
  const token = z.object({ token: z.string() }).parse(redeemRes.data).token;
  await writeNodeTokenFile(tokenPath, token);
  await bootstrap.close();

  const primary = buildServer({
    dbPath: primaryDb,
    deps: {
      run: async () => ({ stdout: '', stderr: '', code: 1 }),
      buildId: 'test-build',
      testModules: [hybridModule],
    },
    config: primaryConfig,
  });
  await primary.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => primary.close());
  const address = primary.server.address();
  assert.ok(address && typeof address === 'object');
  const primaryUrl = `http://127.0.0.1:${address.port}`;

  let secondary: ReturnType<typeof buildServer> | null = null;
  async function startSecondary(remotePolicy: Config['server']['remotePolicy']) {
    if (secondary) {
      await secondary.close();
      secondary = null;
      await waitForPeerOnline(primary, nodeId, false);
    }
    secondary = buildServer({
      dbPath: secondaryDb,
      deps: {
        run: createFakeDesktop(),
        buildId: 'test-build',
        testModules: [hybridModule],
        fetch: fakeFetch,
        probeLocalLlm: async () => true,
      },
      config: {
        ...emptyConfig,
        server: {
          ...emptyConfig.server,
          role: 'secondary',
          nodeId,
          primary: { url: primaryUrl, tokenFile: tokenPath, reconnectMs: 1000 },
          remotePolicy,
        },
      },
    });
    await secondary.listen({ host: '127.0.0.1', port: 0 });
    await waitForPeerOnline(primary, nodeId, true);
  }
  t.after(async () => {
    if (secondary) await secondary.close();
  });

  async function snapshotTools() {
    const mcp = await listMcpToolNames(primary);
    const ask = await injectTrpc(primary, 'POST', 'assistant.ask', { text: 'system audio media notes wake hybrid' });
    assert.equal(ask.ok, true);
    const assistant = capturedToolsByTurn.at(-1) ?? [];
    return { mcp, assistant };
  }

  // 1. Default policy: powerOff, reboot, suspend, and denied capability action are hidden; local actions remain.
  await startSecondary({
    allowDanger: false,
    denyActions: ['system.powerOff', 'system.reboot', 'hybrid.desktopDenied'],
  });
  const restricted = await snapshotTools();
  for (const name of ['system_powerOff', 'system_reboot', 'system_suspend', 'hybrid_desktopDenied']) {
    assert.equal(restricted.mcp.includes(name), false, `expected MCP to hide ${name}`);
    assert.equal(restricted.assistant.includes(name), false, `expected assistant to hide ${name}`);
  }
  for (const name of [
    'system_lock',
    'audio_cycleOutput',
    'notes_add',
    'wake_send',
    'hybrid_localAct',
    'hybrid_desktopAllowed',
  ]) {
    assert.equal(restricted.mcp.includes(name), true, `expected MCP to keep ${name}`);
    assert.equal(restricted.assistant.includes(name), true, `expected assistant to keep ${name}`);
  }

  // Direct call still hits the PC checkRemotePolicy and returns FORBIDDEN.
  const deniedCall = await injectTrpc(primary, 'POST', 'system.powerOff', { confirmed: true });
  assert.equal(deniedCall.ok, false);
  if (!deniedCall.ok) assert.equal(deniedCall.code, 'FORBIDDEN');

  // 2. Reconnect with allowDanger: true (powerOff still denied): reboot and suspend reappear.
  await startSecondary({
    allowDanger: true,
    denyActions: ['system.powerOff'],
  });
  const relaxed = await snapshotTools();
  assert.equal(relaxed.mcp.includes('system_powerOff'), false);
  assert.equal(relaxed.assistant.includes('system_powerOff'), false);
  for (const name of ['system_reboot', 'system_suspend', 'hybrid_desktopDenied']) {
    assert.equal(relaxed.mcp.includes(name), true, `expected MCP to show ${name} after reconnect`);
    assert.equal(relaxed.assistant.includes(name), true, `expected assistant to show ${name} after reconnect`);
  }

  // 3. Reconnect with allowModules: ['audio']: system.* and media.* hidden; audio.* and local actions stay.
  await startSecondary({
    allowDanger: true,
    denyActions: [],
    allowModules: ['audio'],
  });
  const audioOnly = await snapshotTools();
  assert.equal(
    audioOnly.mcp.some((n) => n.startsWith('system_') || n.startsWith('media_')),
    false,
  );
  assert.equal(
    audioOnly.assistant.some((n) => n.startsWith('system_') || n.startsWith('media_')),
    false,
  );
  for (const name of ['audio_cycleOutput', 'notes_add', 'wake_send', 'hybrid_localAct']) {
    assert.equal(audioOnly.mcp.includes(name), true, `expected MCP to keep ${name}`);
    assert.equal(audioOnly.assistant.includes(name), true, `expected assistant to keep ${name}`);
  }
});

void test('old PC without remotePolicy in hello keeps all remote actions visible', async (t) => {
  const capturedToolsByTurn: string[][] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    const parsed = llmToolsBodySchema.parse(JSON.parse(bodyText));
    capturedToolsByTurn.push(parsed.tools.map((tool) => tool.function.name));
    return Response.json({ prompt_eval_count: 100, message: { content: 'Nessuna azione.' } });
  };

  // Start a normal pair just to get a paired primary + token, then replace secondary with a raw old-PC socket.
  const dir = mkdtempSync(join(tmpdir(), 'hub-old-pc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const primaryDb = join(dir, 'primary.db');
  const nodeId = 'pc-old';
  const primaryConfig: Config = {
    ...emptyConfig,
    assistant: { ...emptyConfig.assistant, enabled: true, model: 'test-model', numCtx: 8192 },
    server: { ...emptyConfig.server, role: 'primary' },
  };
  const bootstrap = buildServer({
    dbPath: primaryDb,
    deps: { run: async () => ({ stdout: '', stderr: '', code: 1 }), buildId: 'test-build' },
    config: primaryConfig,
  });
  const codeRes = await injectTrpc(bootstrap, 'POST', 'pairing.createCode', { scope: 'node' });
  const code = z.object({ code: z.string() }).parse(codeRes.data).code;
  const redeemRes = await injectTrpc(bootstrap, 'POST', 'pairing.redeemNode', { code, nodeId, name: 'Old PC' });
  const token = z.object({ token: z.string() }).parse(redeemRes.data).token;
  await bootstrap.close();

  const primary = buildServer({
    dbPath: primaryDb,
    deps: { run: async () => ({ stdout: '', stderr: '', code: 1 }), buildId: 'test-build' },
    config: primaryConfig,
  });
  await primary.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => primary.close());
  const address = primary.server.address();
  assert.ok(address && typeof address === 'object');

  const ws = new NodeWebSocket(`ws://127.0.0.1:${address.port}/node/ws`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  t.after(() => ws.close());
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          t: 'hello',
          nodeId,
          protocol: NODE_PROTOCOL,
          hubVersion: '1.0.0',
          buildId: 'test-build',
          nowMs: Date.now(),
          role: 'secondary',
          capabilities: ['desktop', 'local-llm'],
          modules: [
            { name: 'audio', status: 'on' },
            { name: 'media', status: 'on' },
            { name: 'system', status: 'on' },
          ],
        }),
      );
      resolve();
    });
    ws.addEventListener('error', reject);
  });
  ws.addEventListener('message', (event) => {
    const raw = typeof event.data === 'string' ? event.data : String(event.data);
    const frame = z.object({ t: z.string() }).safeParse(JSON.parse(raw));
    if (!frame.success) return;
    if (frame.data.t === 'ping') {
      ws.send(JSON.stringify({ t: 'pong' }));
      return;
    }
    if (frame.data.t === 'llm-fetch') {
      const req = z.object({ reqId: z.string(), body: z.string().optional() }).parse(JSON.parse(raw));
      void fakeFetch('http://127.0.0.1:11434/api/chat', { method: 'POST', body: req.body }).then(async (res) => {
        ws.send(
          JSON.stringify({
            t: 'llm-res',
            reqId: req.reqId,
            ok: true,
            status: res.status,
            contentType: 'application/json',
            body: await res.text(),
          }),
        );
      });
    }
  });
  await waitForPeerOnline(primary, nodeId, true);

  const mcp = await listMcpToolNames(primary);
  const ask = await injectTrpc(primary, 'POST', 'assistant.ask', { text: 'system audio media notes wake' });
  assert.equal(ask.ok, true);
  const assistant = capturedToolsByTurn.at(-1) ?? [];

  for (const name of ['system_powerOff', 'system_reboot', 'system_suspend']) {
    assert.equal(mcp.includes(name), true, `expected old PC MCP to keep ${name}`);
    assert.equal(assistant.includes(name), true, `expected old PC assistant to keep ${name}`);
  }
});
