import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { defineModule } from './core/module.ts';
import { hostLocalProcedure, ownerProcedure, router } from './core/trpc.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

process.env.NODE_ENV = 'test';

const tokenResultSchema = z.object({ token: z.string() });
const codeResultSchema = z.object({ code: z.string() });
const resFrameSchema = z.object({
  t: z.literal('res'),
  reqId: z.string(),
  ok: z.boolean(),
  code: z.string().optional(),
});

async function mintPairedToken(
  fx: Awaited<ReturnType<typeof startNodePairFixture>>,
  scope: 'deck' | 'owner-desk',
): Promise<string> {
  const createRes = await fx.primaryCall('POST', 'pairing.createCode', { scope });
  assert.equal(createRes.ok, true);
  const { code } = codeResultSchema.parse(createRes.data);
  const redeemRes = await fx.primaryCall('POST', 'pairing.redeem', { code, deviceName: `Device ${scope}` });
  assert.equal(redeemRes.ok, true);
  return tokenResultSchema.parse(redeemRes.data).token;
}

void test('B9: ownerProcedure runs for loopback and owner-desk without loopback kind; deck and hostLocalProcedure fail on secondary via res frame', async (t) => {
  const seenOwnerClients: unknown[] = [];
  let hostLocalCalls = 0;

  const callerModule = defineModule({
    name: 'callertest',
    runsOn: 'capability:desktop',
    create: () => ({
      router: router({
        ownerAction: ownerProcedure
          .meta({ label: 'Azione proprietario', description: 'Run an owner-only action' })
          .mutation(({ ctx }) => {
            seenOwnerClients.push(ctx.client);
            return { ok: true, kind: ctx.client.kind };
          }),
        hostOnly: hostLocalProcedure
          .meta({ label: 'Solo host', description: 'Run a host-local action' })
          .mutation(() => {
            hostLocalCalls += 1;
            return { ok: true };
          }),
      }),
    }),
  });

  const fx = await startNodePairFixture(t, {
    testModules: [callerModule],
    captureFrames: true,
  });

  const ownerDeskToken = await mintPairedToken(fx, 'owner-desk');
  const deckToken = await mintPairedToken(fx, 'deck');

  const loopbackRes = await fx.primaryCall('POST', 'callertest.ownerAction', {});
  assert.equal(loopbackRes.ok, true);

  const ownerDeskRes = await fx.primaryCall(
    'POST',
    'callertest.ownerAction',
    {},
    { remoteAddress: '192.0.2.10', headers: { authorization: `Bearer ${ownerDeskToken}` } },
  );
  assert.equal(ownerDeskRes.ok, true);
  assert.equal(seenOwnerClients.length, 2);

  for (const client of seenOwnerClients) {
    const parsed = z.object({ kind: z.string(), scope: z.string().optional() }).parse(client);
    assert.notEqual(parsed.kind, 'loopback');
    assert.deepEqual(parsed, { kind: 'device', scope: 'owner-desk' });
  }

  const framesBeforeDeck = fx.capturedFrames.length;
  const deckRes = await fx.primaryCall(
    'POST',
    'callertest.ownerAction',
    {},
    { remoteAddress: '192.0.2.11', headers: { authorization: `Bearer ${deckToken}` } },
  );
  assert.equal(deckRes.ok, false);
  assert.equal(deckRes.code, 'FORBIDDEN');
  assert.equal(seenOwnerClients.length, 2);

  const deckResFrame = fx.capturedFrames
    .slice(framesBeforeDeck)
    .filter((entry) => entry.direction === 'secondary->primary')
    .map((entry) => resFrameSchema.safeParse(entry.frame))
    .find((parsed) => parsed.success && !parsed.data.ok);
  assert.ok(deckResFrame?.success, 'expected FORBIDDEN res frame from secondary for deck caller');
  assert.equal(deckResFrame.data.code, 'FORBIDDEN');

  const framesBeforeHost = fx.capturedFrames.length;
  const hostLocalRes = await fx.primaryCall('POST', 'callertest.hostOnly', {});
  assert.equal(hostLocalRes.ok, false);
  assert.equal(hostLocalRes.code, 'FORBIDDEN');
  assert.equal(hostLocalCalls, 0);

  const hostResFrame = fx.capturedFrames
    .slice(framesBeforeHost)
    .filter((entry) => entry.direction === 'secondary->primary')
    .map((entry) => resFrameSchema.safeParse(entry.frame))
    .find((parsed) => parsed.success && !parsed.data.ok);
  assert.ok(hostResFrame?.success, 'expected FORBIDDEN res frame from secondary for hostLocalProcedure');
  assert.equal(hostResFrame.data.code, 'FORBIDDEN');
});
