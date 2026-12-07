import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { z } from 'zod';
import { emptyConfig } from '../core/config.ts';
import type { Run } from '../core/exec.ts';
import { writeNodeTokenFile } from '../core/node-token-file.ts';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from './fake-desktop.ts';

export type RecordedRun = { cmd: string; args: readonly string[] };

const trpcDataEnvelope = z.object({ result: z.object({ data: z.unknown() }) });
const trpcErrorEnvelope = z.object({ error: z.object({ message: z.string(), data: z.object({ code: z.string() }) }) });
const nodesStateSchema = z.object({
  peers: z.array(z.object({ nodeId: z.string(), online: z.boolean() })),
  remoteModules: z.record(z.string(), z.object({ online: z.boolean(), nodeId: z.string() })),
});

export async function startNodePairFixture(
  t: TestContext,
  { primaryRun, secondaryRun, nodeId = 'pc-main' }: { primaryRun?: Run; secondaryRun?: Run; nodeId?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-node-pair-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const primaryDb = join(dir, 'primary.db');
  const secondaryDb = join(dir, 'secondary.db');
  const tokenPath = join(dir, 'node.token');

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

  const primaryConfig = {
    ...emptyConfig,
    audio: audioConfig,
    server: { ...emptyConfig.server, role: 'primary' as const },
  };

  const bootstrap = buildServer({
    dbPath: primaryDb,
    deps: { run: recordedPrimaryRun, buildId: 'test-build' },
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
    deps: { run: recordedPrimaryRun, buildId: 'test-build' },
    config: primaryConfig,
  });
  await primary.listen({ host: '127.0.0.1', port: 0 });
  const address = primary.server.address();
  assert.ok(address && typeof address === 'object');
  const primaryUrl = `http://127.0.0.1:${address.port}`;

  const secondaryConfig = {
    ...emptyConfig,
    audio: audioConfig,
    server: {
      ...emptyConfig.server,
      role: 'secondary' as const,
      nodeId,
      primary: { url: primaryUrl, tokenFile: tokenPath, reconnectMs: 1000 },
    },
  };

  let secondary: ReturnType<typeof buildServer> | null = null;
  let secondaryClosed = true;

  async function startSecondary() {
    if (secondary && !secondaryClosed) return;
    secondary = buildServer({
      dbPath: secondaryDb,
      deps: { run: recordedSecondaryRun, buildId: 'test-build' },
      config: secondaryConfig,
    });
    secondaryClosed = false;
    await secondary.listen({ host: '127.0.0.1', port: 0 });
  }

  async function stopSecondary() {
    if (!secondary || secondaryClosed) return;
    secondaryClosed = true;
    await secondary.close();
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
    await primary.close();
  });

  await startSecondary();
  await waitForPeerOnline(true);

  const injectTrpc = async (
    target: ReturnType<typeof buildServer>,
    method: 'GET' | 'POST',
    path: string,
    input?: object,
  ) => {
    const res = await target.inject({
      method,
      url:
        method === 'GET' && input
          ? `/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`
          : `/trpc/${path}`,
      headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
      payload: method === 'POST' ? JSON.stringify(input ?? {}) : undefined,
    });
    const raw: unknown = res.json();
    if (res.statusCode === 200)
      return { ok: true as const, status: res.statusCode, data: trpcDataEnvelope.parse(raw).result.data };
    const err = trpcErrorEnvelope.parse(raw).error;
    return { ok: false as const, status: res.statusCode, code: err.data.code, message: err.message };
  };

  return {
    primary,
    get secondary() {
      assert.ok(secondary);
      return secondary;
    },
    primaryRunCalls,
    secondaryRunCalls,
    startSecondary,
    stopSecondary,
    waitForPeerOnline,
    primaryCall: (method: 'GET' | 'POST', path: string, input?: object) => injectTrpc(primary, method, path, input),
    secondaryCall: (method: 'GET' | 'POST', path: string, input?: object) => {
      assert.ok(secondary);
      return injectTrpc(secondary, method, path, input);
    },
  };
}
