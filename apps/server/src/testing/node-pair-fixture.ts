import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { WebSocket as NodeWebSocket } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { z } from 'zod';
import { emptyConfig, type Config } from '../core/config.ts';
import type { createConfirmations } from '../core/confirmations.ts';
import type { Run } from '../core/exec.ts';
import type { ModuleDefinition } from '../core/module.ts';
import type { VoiceDeps } from '../core/voice.ts';
import { writeNodeTokenFile } from '../core/node-token-file.ts';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from './fake-desktop.ts';

export type RecordedRun = { cmd: string; args: readonly string[] };
export type CapturedNodeFrame = {
  direction: 'primary->secondary' | 'secondary->primary';
  frame: unknown;
};

type CallOptions = {
  headers?: Record<string, string>;
  remoteAddress?: string;
};

const trpcDataEnvelope = z.object({ result: z.object({ data: z.unknown().optional() }) });
const trpcErrorEnvelope = z.object({ error: z.object({ message: z.string(), data: z.object({ code: z.string() }) }) });
const nodesStateSchema = z.object({
  peers: z.array(z.object({ nodeId: z.string(), online: z.boolean() })),
  remoteModules: z.record(z.string(), z.object({ online: z.boolean(), nodeId: z.string() })),
});

function parseJsonFrame(raw: unknown): unknown {
  const text =
    typeof raw === 'string'
      ? raw
      : Buffer.isBuffer(raw)
        ? raw.toString('utf8')
        : raw instanceof ArrayBuffer
          ? Buffer.from(raw).toString('utf8')
          : ArrayBuffer.isView(raw)
            ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
            : '';
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function safeCloseCode(code: number): number {
  return code === 1005 || code === 1006 || code < 1000 || code > 4999 ? 1000 : code;
}

async function startNodeWsRelay(t: TestContext, primaryPort: number, captured: CapturedNodeFrame[]): Promise<string> {
  const relay = fastify({ logger: false });
  relay.register(fastifyWebsocket);
  relay.register(async (scope) => {
    scope.get('/node/ws', { websocket: true }, (downstream, req) => {
      const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const upstream = new NodeWebSocket(`ws://127.0.0.1:${primaryPort}/node/ws`, {
        headers: { ...(auth && { Authorization: auth }), Host: `127.0.0.1:${primaryPort}` },
      });
      const pendingToUpstream: string[] = [];

      upstream.addEventListener('open', () => {
        for (const msg of pendingToUpstream) upstream.send(msg);
        pendingToUpstream.length = 0;
      });
      upstream.addEventListener('message', (event) => {
        const text = typeof event.data === 'string' ? event.data : String(event.data);
        captured.push({ direction: 'primary->secondary', frame: parseJsonFrame(text) });
        if (downstream.readyState === 1) downstream.send(text);
      });
      upstream.addEventListener('close', (event) => {
        if (downstream.readyState === 1 || downstream.readyState === 0) {
          downstream.close(safeCloseCode(event.code), event.reason);
        }
      });

      downstream.on('message', (data: unknown) => {
        const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
        captured.push({ direction: 'secondary->primary', frame: parseJsonFrame(text) });
        if (upstream.readyState === 1) upstream.send(text);
        else if (upstream.readyState === 0) pendingToUpstream.push(text);
      });
      downstream.once('close', (code: number) => {
        if (upstream.readyState === 1 || upstream.readyState === 0) upstream.close(safeCloseCode(code));
      });
    });
  });
  await relay.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => relay.close());
  const relayAddress = relay.server.address();
  assert.ok(relayAddress && typeof relayAddress === 'object');
  return `http://127.0.0.1:${relayAddress.port}`;
}

export async function startNodePairFixture(
  t: TestContext,
  {
    primaryRun,
    secondaryRun,
    nodeId = 'pc-main',
    testModules = [],
    moduleRoots = [],
    primaryFetch,
    secondaryFetch,
    secondaryProbeLocalLlm,
    primaryAssistant,
    primaryMcp,
    primaryPomodoro,
    primaryWakeTargets,
    primaryRemotePolicy,
    primaryOnConfirmations,
    secondaryAssistant,
    secondaryVoice,
    secondaryVoiceDeps,
    secondaryRemotePolicy,
    secondaryTheme,
    secondaryWebRoot,
    captureFrames = false,
  }: {
    primaryRun?: Run;
    secondaryRun?: Run;
    nodeId?: string;
    testModules?: readonly ModuleDefinition[];
    /** Discovered module roots, loaded by both nodes (the bootstrap server skips them). */
    moduleRoots?: readonly string[];
    primaryFetch?: typeof fetch;
    secondaryFetch?: typeof fetch;
    secondaryProbeLocalLlm?: () => Promise<boolean>;
    primaryAssistant?: Config['assistant'];
    primaryMcp?: Config['mcp'];
    primaryPomodoro?: Config['pomodoro'];
    primaryWakeTargets?: Config['server']['wakeTargets'];
    primaryRemotePolicy?: Config['server']['remotePolicy'];
    primaryOnConfirmations?: (confirmations: ReturnType<typeof createConfirmations>) => void;
    secondaryAssistant?: Config['assistant'];
    secondaryVoice?: Config['voice'];
    secondaryVoiceDeps?: VoiceDeps;
    secondaryRemotePolicy?: Config['server']['remotePolicy'];
    secondaryTheme?: Config['theme'];
    secondaryWebRoot?: string;
    captureFrames?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-node-pair-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const primaryDb = join(dir, 'primary.db');
  const secondaryDb = join(dir, 'secondary.db');
  const tokenPath = join(dir, 'node.token');
  const capturedFrames: CapturedNodeFrame[] = [];

  const primaryRunCalls: RecordedRun[] = [];
  const recordedPrimaryRun: Run = (cmd, args, opts) => {
    primaryRunCalls.push({ cmd, args });
    return primaryRun ? primaryRun(cmd, args, opts) : Promise.resolve({ stdout: '', stderr: '', code: 1 });
  };

  const secondaryRunCalls: RecordedRun[] = [];
  const baseSecondaryRun = secondaryRun ?? createFakeDesktop();
  const recordedSecondaryRun: Run = (cmd, args, opts) => {
    secondaryRunCalls.push({ cmd, args });
    return baseSecondaryRun(cmd, args, opts);
  };

  const audioConfig = {
    outputs: [
      { label: 'Cuffie', match: 'USB Headset' },
      { label: 'Casse', match: 'HDMI Monitor' },
    ],
  };

  const primaryConfig: Config = {
    ...emptyConfig,
    ...(primaryAssistant && { assistant: primaryAssistant }),
    ...(primaryMcp && { mcp: primaryMcp }),
    ...(primaryPomodoro && { pomodoro: primaryPomodoro }),
    audio: audioConfig,
    server: {
      ...emptyConfig.server,
      role: 'primary',
      ...(primaryWakeTargets && { wakeTargets: primaryWakeTargets }),
      ...(primaryRemotePolicy && { remotePolicy: primaryRemotePolicy }),
    },
  };

  const bootstrap = buildServer({
    dbPath: primaryDb,
    deps: { run: recordedPrimaryRun, buildId: 'test-build', testModules },
    config: primaryConfig,
  });
  const codeRes = await bootstrap.inject({
    method: 'POST',
    url: '/trpc/pairing.createCode',
    headers: { 'content-type': 'application/json' },
    payload: { scope: 'node' },
  });
  const code = z.object({ code: z.string() }).parse(trpcDataEnvelope.parse(codeRes.json()).result.data).code;
  const redeemRes = await bootstrap.inject({
    method: 'POST',
    url: '/trpc/pairing.redeemNode',
    headers: { 'content-type': 'application/json' },
    payload: { code, nodeId, name: 'PC' },
  });
  const token = z.object({ token: z.string() }).parse(trpcDataEnvelope.parse(redeemRes.json()).result.data).token;
  await writeNodeTokenFile(tokenPath, token);
  await bootstrap.close();

  const primary = buildServer({
    dbPath: primaryDb,
    deps: {
      run: recordedPrimaryRun,
      buildId: 'test-build',
      testModules,
      ...(primaryFetch && { fetch: primaryFetch }),
      ...(primaryOnConfirmations && { onConfirmations: primaryOnConfirmations }),
    },
    config: primaryConfig,
    moduleRoots,
  });
  await primary.listen({ host: '127.0.0.1', port: 0 });
  const address = primary.server.address();
  assert.ok(address && typeof address === 'object');
  const primaryUrl = captureFrames
    ? await startNodeWsRelay(t, address.port, capturedFrames)
    : `http://127.0.0.1:${address.port}`;

  const secondaryConfig: Config = {
    ...emptyConfig,
    audio: audioConfig,
    ...(secondaryAssistant && { assistant: secondaryAssistant }),
    ...(secondaryVoice && { voice: secondaryVoice }),
    ...(secondaryTheme && { theme: secondaryTheme }),
    server: {
      ...emptyConfig.server,
      role: 'secondary',
      nodeId,
      primary: { url: primaryUrl, tokenFile: tokenPath, reconnectMs: 1000 },
      ...(secondaryRemotePolicy && { remotePolicy: secondaryRemotePolicy }),
    },
  };

  let secondary: ReturnType<typeof buildServer> | null = null;
  let secondaryClosed = true;
  let primaryClosed = false;

  async function startSecondary() {
    if (secondary && !secondaryClosed) return;
    secondary = buildServer({
      dbPath: secondaryDb,
      deps: {
        run: recordedSecondaryRun,
        buildId: 'test-build',
        testModules,
        ...(secondaryFetch && { fetch: secondaryFetch }),
        ...(secondaryVoiceDeps && { voice: secondaryVoiceDeps }),
        probeLocalLlm: secondaryProbeLocalLlm ?? (secondaryFetch ? undefined : async () => false),
      },
      config: secondaryConfig,
      moduleRoots,
      ...(secondaryWebRoot && { webRoot: secondaryWebRoot }),
    });
    secondaryClosed = false;
    await secondary.listen({ host: '127.0.0.1', port: 0 });
  }

  async function stopSecondary() {
    if (!secondary || secondaryClosed) return;
    secondaryClosed = true;
    await secondary.close();
  }

  async function stopPrimary() {
    if (primaryClosed) return;
    primaryClosed = true;
    await primary.close();
  }

  async function waitForPeerOnline(expected: boolean, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await primary.inject({ method: 'GET', url: '/trpc/nodes.state' });
      const state = nodesStateSchema.parse(trpcDataEnvelope.parse(res.json()).result.data);
      const peer = state.peers.find((item) => item.nodeId === nodeId);
      if (peer && peer.online === expected) return state;
      await sleep(10);
    }
    throw new Error(`Timed out waiting for peer ${nodeId} online=${String(expected)}`);
  }

  t.after(async () => {
    await stopSecondary();
    await stopPrimary();
  });

  await startSecondary();
  await waitForPeerOnline(true);

  const injectTrpc = async (
    target: ReturnType<typeof buildServer>,
    method: 'GET' | 'POST',
    path: string,
    input?: object,
    callOpts: CallOptions = {},
  ) => {
    const res = await target.inject({
      method,
      url:
        method === 'GET' && input
          ? `/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`
          : `/trpc/${path}`,
      ...(callOpts.remoteAddress && { remoteAddress: callOpts.remoteAddress }),
      headers: {
        ...callOpts.headers,
        ...(method === 'POST' && { 'content-type': 'application/json' }),
      },
      payload: method === 'POST' ? JSON.stringify(input ?? {}) : undefined,
    });
    const raw: unknown = res.json();
    if (res.statusCode === 200)
      return { ok: true as const, status: res.statusCode, data: trpcDataEnvelope.parse(raw).result.data };
    const err = trpcErrorEnvelope.parse(raw).error;
    return { ok: false as const, status: res.statusCode, code: err.data.code, message: err.message };
  };

  return {
    dir,
    primaryDb,
    primaryUrl,
    primaryConfig,
    primary,
    get secondary() {
      assert.ok(secondary);
      return secondary;
    },
    primaryRunCalls,
    secondaryRunCalls,
    capturedFrames,
    startSecondary,
    stopSecondary,
    stopPrimary,
    waitForPeerOnline,
    primaryCall: (method: 'GET' | 'POST', path: string, input?: object, callOpts?: CallOptions) =>
      injectTrpc(primary, method, path, input, callOpts),
    secondaryCall: (method: 'GET' | 'POST', path: string, input?: object, callOpts?: CallOptions) => {
      assert.ok(secondary);
      return injectTrpc(secondary, method, path, input, callOpts);
    },
  };
}
