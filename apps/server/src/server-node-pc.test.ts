import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { OLLAMA_TAGS_URL } from './core/llm-remote.ts';
import { ollamaUrl } from './core/ollama.ts';
import type { VoiceDeps } from './core/voice.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

process.env.NODE_ENV = 'test';

const codeSchema = z.object({ code: z.string() });
const tokenSchema = z.object({ token: z.string() });
const stateSchema = z.object({ phase: z.string(), error: z.string().nullable(), text: z.string() });
const AI = {
  enabled: true,
  model: 'test-model',
  numCtx: 4096,
  decisionModel: '',
  cloud: { url: '', model: '', mode: 'fallback' as const, dailyCap: 200 },
};
const VOICE = { enabled: true, modelDir: '/tmp/voice-fixture', input: 'fixture-source' };

function fakeVoiceDeps(spoken: string[]): VoiceDeps {
  return {
    session: async () => ({
      accept: async () => true,
      transcribe: async () => 'che ore sono',
      synthesize: async (text) => {
        spoken.push(text);
        return { samples: new Float32Array(1), sampleRate: 22050 };
      },
      close: async () => {},
    }),
    capture: async function* () {
      yield new Uint8Array(2048);
    },
    play: async () => {},
  };
}

type Fx = Awaited<ReturnType<typeof startNodePairFixture>>;

async function pairedDevice(fx: Fx, scope: 'deck' | 'owner-desk') {
  const created = await fx.primaryCall('POST', 'pairing.createCode', { scope });
  assert.equal(created.ok, true);
  const { code } = codeSchema.parse(created.ok && created.data);
  const redeemed = await fx.primaryCall('POST', 'pairing.redeem', { code, deviceName: `Device ${scope}` });
  assert.equal(redeemed.ok, true);
  const { token } = tokenSchema.parse(redeemed.ok && redeemed.data);
  const list = await fx.primaryCall('GET', 'devices.list');
  const id = z
    .array(z.object({ id: z.number(), name: z.string() }))
    .parse(list.ok && list.data)
    .find((device) => device.name === `Device ${scope}`)?.id;
  assert.ok(id !== undefined);
  return {
    id,
    call: (method: 'GET' | 'POST', path: string, input?: object) =>
      fx.primaryCall(method, path, input, {
        remoteAddress: '192.0.2.10',
        headers: { authorization: `Bearer ${token}` },
      }),
  };
}

async function startFixture(t: Parameters<typeof startNodePairFixture>[0], spoken: string[] = []) {
  return startNodePairFixture(t, {
    captureFrames: true,
    primaryAssistant: AI,
    secondaryAssistant: AI,
    secondaryVoice: VOICE,
    secondaryVoiceDeps: fakeVoiceDeps(spoken),
    secondaryFetch: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === OLLAMA_TAGS_URL) return Response.json({ models: [{ name: 'test-model' }] });
      if (url === ollamaUrl) return Response.json({ prompt_eval_count: 10, message: { content: 'Sono le dieci.' } });
      return new Response('', { status: 404 });
    },
  });
}

async function settled(call: Fx['secondaryCall']) {
  for (let i = 0; i < 200; i += 1) {
    const res = await call('GET', 'voice.state');
    const state = stateSchema.parse(res.ok && res.data);
    if (['idle', 'muted', 'error'].includes(state.phase)) return state;
    await sleep(15);
  }
  throw new Error('voice did not settle');
}

void test('A: a pc_access owner desk drives the PC voice through the server', async (t) => {
  const fx = await startFixture(t);
  const desk = await pairedDevice(fx, 'owner-desk');
  assert.equal((await fx.primaryCall('POST', 'devices.setPcAccess', { id: desk.id, pcAccess: true })).ok, true);

  const session = await desk.call('GET', 'pairing.session');
  assert.deepEqual(session.ok && session.data, { kind: 'device', scope: 'owner-desk', pcAccess: true });

  assert.equal((await desk.call('POST', 'voice.mute', { muted: true })).ok, true);
  const muted = await desk.call('GET', 'voice.state');
  assert.equal(stateSchema.parse(muted.ok && muted.data).phase, 'muted');
  // The state comes from the PC, not from the server's own (disabled) voice.
  assert.equal(stateSchema.parse((await fx.secondaryCall('GET', 'voice.state')).data).phase, 'muted');
  assert.equal((await desk.call('POST', 'voice.mute', { muted: false })).ok, true);

  const started = await desk.call('POST', 'voice.start', {});
  assert.equal(started.ok, true);
  assert.equal((await settled(fx.secondaryCall)).phase, 'idle');
  const callers = fx.capturedFrames.flatMap(({ direction, frame }) => {
    const parsed = z.object({ t: z.literal('req'), caller: z.object({ kind: z.string() }) }).safeParse(frame);
    return direction === 'primary->secondary' && parsed.success ? [parsed.data.caller.kind] : [];
  });
  assert.ok(callers.length >= 3 && callers.every((kind) => kind === 'pc'));
});

void test('A: devices without pc_access, deck devices and agents never reach the PC voice', async (t) => {
  const fx = await startFixture(t);
  const owner = await pairedDevice(fx, 'owner-desk');
  const deck = await pairedDevice(fx, 'deck');
  const before = fx.capturedFrames.filter(
    ({ direction, frame }) =>
      direction === 'primary->secondary' && z.object({ t: z.literal('req') }).safeParse(frame).success,
  ).length;

  for (const path of ['voice.start', 'voice.mute']) {
    const input = path === 'voice.mute' ? { muted: true } : {};
    assert.equal((await owner.call('POST', path, input)).ok, false);
    const refused = await deck.call('POST', path, input);
    assert.equal(!refused.ok && refused.code, 'FORBIDDEN');
  }
  assert.equal((await owner.call('GET', 'voice.state')).ok, false);

  // A deck device cannot be granted the permission, and an agent cannot grant it.
  const grant = await fx.primaryCall('POST', 'devices.setPcAccess', { id: deck.id, pcAccess: true });
  assert.equal(!grant.ok && grant.code, 'BAD_REQUEST');
  const agent = await fx.primaryCall('POST', 'agents.create', { name: 'Fixture agent' });
  const agentToken = z.object({ token: z.string() }).parse(agent.ok && agent.data).token;
  const agentHeaders = { remoteAddress: '192.0.2.11', headers: { authorization: `Bearer ${agentToken}` } };
  // Agents have no tRPC identity at all: both calls are refused before any procedure runs.
  assert.equal((await fx.primaryCall('POST', 'voice.mute', { muted: true }, agentHeaders)).ok, false);
  assert.equal(
    (await fx.primaryCall('POST', 'devices.setPcAccess', { id: owner.id, pcAccess: true }, agentHeaders)).ok,
    false,
  );

  const after = fx.capturedFrames.filter(
    ({ direction, frame }) =>
      direction === 'primary->secondary' && z.object({ t: z.literal('req') }).safeParse(frame).success,
  ).length;
  assert.equal(after, before);
});

void test('A: revoking pc_access takes effect on the next call', async (t) => {
  const fx = await startFixture(t);
  const desk = await pairedDevice(fx, 'owner-desk');
  await fx.primaryCall('POST', 'devices.setPcAccess', { id: desk.id, pcAccess: true });
  assert.equal((await desk.call('GET', 'voice.state')).ok, true);
  await fx.primaryCall('POST', 'devices.setPcAccess', { id: desk.id, pcAccess: false });
  assert.equal((await desk.call('GET', 'voice.state')).ok, false);
});

void test('A: with the PC offline the voice call answers Peer node offline', async (t) => {
  const fx = await startFixture(t);
  const desk = await pairedDevice(fx, 'owner-desk');
  await fx.primaryCall('POST', 'devices.setPcAccess', { id: desk.id, pcAccess: true });
  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);
  const res = await desk.call('GET', 'voice.state');
  assert.equal(!res.ok && res.code, 'PRECONDITION_FAILED');
  assert.equal(!res.ok && res.message, 'Peer node offline');
});

void test('B1: catalog.state of a pc_access desk is the PC catalog; offline, deck and agent get no server list', async (t) => {
  const fx = await startFixture(t);
  const desk = await pairedDevice(fx, 'owner-desk');
  const deck = await pairedDevice(fx, 'deck');
  const stateReqs = () =>
    fx.capturedFrames.filter(
      ({ direction, frame }) =>
        direction === 'primary->secondary' && z.object({ path: z.literal('catalog.state') }).safeParse(frame).success,
    ).length;
  // Without the switch the desk keeps reading the server's own state, read-only.
  assert.equal((await desk.call('GET', 'catalog.state')).ok, true);
  assert.equal(stateReqs(), 0);

  await fx.primaryCall('POST', 'devices.setPcAccess', { id: desk.id, pcAccess: true });
  const state = await desk.call('GET', 'catalog.state');
  assert.equal(z.object({ canManage: z.boolean() }).parse(state.ok && state.data).canManage, true);
  assert.equal(stateReqs(), 1);
  // The server's loopback keeps its local state: no frame goes out.
  assert.equal((await fx.primaryCall('GET', 'catalog.state')).ok, true);
  assert.equal(stateReqs(), 1);

  assert.equal((await deck.call('GET', 'catalog.state')).ok, false);
  const agent = await fx.primaryCall('POST', 'agents.create', { name: 'Fixture agent' });
  const agentToken = z.object({ token: z.string() }).parse(agent.ok && agent.data).token;
  const agentCall = await fx.primaryCall('GET', 'catalog.state', undefined, {
    remoteAddress: '192.0.2.11',
    headers: { authorization: `Bearer ${agentToken}` },
  });
  assert.equal(agentCall.ok, false);
  assert.equal(stateReqs(), 1);

  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);
  const offline = await desk.call('GET', 'catalog.state');
  assert.equal(!offline.ok && offline.code, 'PRECONDITION_FAILED');
  assert.equal(!offline.ok && offline.message, 'Peer node offline');
});

void test('C1: catalog mutations reach the PC only for a pc_access desk, which then manages them', async (t) => {
  const fx = await startFixture(t);
  const desk = await pairedDevice(fx, 'owner-desk');
  const deck = await pairedDevice(fx, 'deck');
  const reqs = () =>
    fx.capturedFrames.filter(
      ({ direction, frame }) =>
        direction === 'primary->secondary' &&
        z.object({ path: z.literal('catalog.addSource') }).safeParse(frame).success,
    ).length;

  const stateOf = async () =>
    z
      .object({ canManage: z.boolean() })
      .parse((await desk.call('GET', 'catalog.state')).ok && (await desk.call('GET', 'catalog.state')).data);
  assert.equal((await stateOf()).canManage, false);
  const refused = await desk.call('POST', 'catalog.addSource', { url: 'not a git url' });
  assert.equal(!refused.ok && refused.code, 'FORBIDDEN');
  assert.equal((await deck.call('POST', 'catalog.addSource', { url: 'not a git url' })).ok, false);
  assert.equal(reqs(), 0);

  await fx.primaryCall('POST', 'devices.setPcAccess', { id: desk.id, pcAccess: true });
  assert.equal((await stateOf()).canManage, true);
  // The PC's own catalog service answers (here: it refuses the URL), so the call ran there as the PC itself.
  const forwarded = await desk.call('POST', 'catalog.addSource', { url: 'not a git url' });
  assert.equal(forwarded.ok, false);
  assert.notEqual(!forwarded.ok && forwarded.code, 'FORBIDDEN');
  assert.equal(reqs(), 1);
});
