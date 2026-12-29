import { noopInbox, noopSeedSchedule, noopTrackJob } from './core/module.ts';
import { createCapabilityRegistry } from './core/capabilities.ts';
import { createFocusHistory } from './core/focus-history.ts';
/* oxlint-disable no-underscore-dangle -- tRPC exposes procedure type and meta only through _def */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRPCError, callTRPCProcedure, type AnyProcedure } from '@trpc/server';
import { z } from 'zod';
import { emptyConfig } from './core/config.ts';
import { createAppRouter } from './router.ts';
import { publicModules } from './modules.ts';
import { openDb } from './db/index.ts';
import fastify from 'fastify';
import { after } from 'node:test';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';

// tRPC types `_def.procedures` as the nested router tree but fills it with a flat path-to-procedure map.
function isProcedure(value: unknown): value is AnyProcedure {
  return typeof value === 'function';
}

process.env.NODE_ENV = 'test';

const db = openDb(':memory:');
const closes: Array<() => void | Promise<void>> = [];
const appRouter = createAppRouter(
  publicModules,
  {
    db,
    run: createFakeDesktop(),
    fetch,
    log: fastify().log,
    zones: new Set(),
    focusHistory: createFocusHistory(db),
    capabilities: createCapabilityRegistry(),
    trackJob: noopTrackJob,
    seedSchedule: noopSeedSchedule,
    inbox: noopInbox,
    desktopNotify: () => false,
  },
  emptyConfig,
  (close) => closes.push(close),
);
after(async () => {
  for (const close of closes) await close();
  db.$client.close();
});

const metaSchema = z.object({ label: z.string().trim().min(1), description: z.string().min(1) });

void test('metadata validation refuses missing or blank action labels', () => {
  assert.equal(metaSchema.safeParse({ description: 'Run an action' }).success, false);
  assert.equal(metaSchema.safeParse({ label: '  ', description: 'Run an action' }).success, false);
});

const mutations = Object.entries<unknown>(appRouter._def.procedures).flatMap(([path, procedure]) =>
  isProcedure(procedure) && procedure._def.type === 'mutation' ? [{ path, procedure }] : [],
);

// Later steps derive LLM tools from this meta, so no action may lack it.
void test('every mutation carries an Italian label and an English description in its meta', () => {
  assert.deepEqual(mutations.map((m) => m.path).toSorted(), [
    'agents.create',
    'agents.revoke',
    'agents.setPcAccess',
    'assistant.ask',
    'assistant.clearHistory',
    'assistant.newConversation',
    'assistant.newThread',
    'assistant.removeHistory',
    'assistant.warm',
    'audio.cycleOutput',
    'audio.setOutput',
    'audio.setVolume',
    'audio.stepVolume',
    'audio.toggleMicMute',
    'audio.toggleMute',
    'backup.run',
    'bar.run',
    'calendar.add',
    'calendar.addPeople',
    'calendar.addSeries',
    'calendar.addShifts',
    'calendar.brief.ensureToday',
    'calendar.brief.refresh',
    'calendar.editOccurrence',
    'calendar.remove',
    'calendar.removeSeries',
    'calendar.restore',
    'calendar.restoreOccurrence',
    'calendar.restoreSeries',
    'calendar.setWith',
    'calendar.update',
    'calendar.updatePerson',
    'calendar.updateSeries',
    'catalog.addSource',
    'catalog.applyChanges',
    'catalog.install',
    'catalog.remove',
    'catalog.removeSource',
    'catalog.syncSource',
    'catalog.update',
    'confirmations.confirm',
    'confirmations.deny',
    'devices.revoke',
    'devices.setPcAccess',
    'extraction.edit',
    'extraction.preview',
    'extraction.reject',
    'extraction.request',
    'extraction.sources',
    'inbox.markRead',
    'inbox.markWriterRead',
    'inbox.reply',
    'inbox.undo',
    'jobs.cancel',
    'layout.reset',
    'layout.save',
    'media.next',
    'media.playPause',
    'media.previous',
    'media.seek',
    'nodes.dismissFallbackNotice',
    'nodes.revoke',
    'notes.add',
    'notes.edit',
    'notes.remove',
    'notes.restore',
    'pairing.createCode',
    'pairing.redeem',
    'pairing.redeemNode',
    'pomodoro.configure',
    'pomodoro.pause',
    'pomodoro.resume',
    'pomodoro.skip',
    'pomodoro.start',
    'pomodoro.startFor',
    'pomodoro.startTagged',
    'pomodoro.stop',
    'push.subscribe',
    'push.unsubscribe',
    'schedules.create',
    'schedules.delete',
    'schedules.runNow',
    'schedules.update',
    'settings.restore',
    'settings.save',
    'settings.saveCore',
    'settings.savePrivacy',
    'system.lock',
    'system.monitor.setOrientation',
    'system.monitor.toggle',
    'system.powerOff',
    'system.reboot',
    'system.suspend',
    'system.toggleWorkspace',
    'theme.choose',
    'theme.delete',
    'theme.rename',
    'theme.save',
    'voice.cancel',
    'voice.mute',
    'voice.start',
    'voice.stop',
    'voice.text',
    'voice.transcribeClip',
    'wake.send',
  ]);
  for (const { path, procedure } of mutations) {
    assert.ok(metaSchema.safeParse(procedure._def.meta).success, `${path} has no meta.label or meta.description`);
  }
});

void test('every danger mutation is refused without confirmed: true and runs with it', async (t) => {
  const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() }, config: emptyConfig });
  t.after(() => app.close());
  const danger = mutations.filter(
    ({ procedure }) => z.object({ danger: z.literal(true) }).safeParse(procedure._def.meta).success,
  );
  assert.deepEqual(danger.map((m) => m.path).toSorted(), [
    'agents.revoke',
    'assistant.clearHistory',
    'assistant.removeHistory',
    'catalog.install',
    'catalog.remove',
    'catalog.removeSource',
    'catalog.update',
    'devices.revoke',
    'jobs.cancel',
    'nodes.revoke',
    'settings.restore',
    'system.powerOff',
    'system.reboot',
    'system.suspend',
    'theme.delete',
  ]);
  for (const { path } of danger) {
    const call = (input: object) =>
      app.inject({
        method: 'POST',
        url: `/trpc/${path}`,
        headers: { 'content-type': 'application/json' },
        payload: input,
      });
    // From the PC, so only the missing confirmation can refuse it. The ids do not exist (a delete answers 404) and the
    // fake desktop only records power commands (200): either way the action ran.
    const args = {
      id: path.startsWith('catalog.') ? 'missing' : 999,
      sourceId: 'missing',
      name: 'missing',
      jobId: 'missing',
      nodeId: 'missing',
    };
    assert.equal((await call(args)).statusCode, 412, path);
    assert.equal((await call({ ...args, confirmed: false })).statusCode, 412, path);
    assert.ok([200, 404].includes((await call({ ...args, confirmed: true })).statusCode), path);
  }
});

// Plan 280 B1. A guest is someone else's phone: a new procedure must refuse it without anyone remembering to.
void test('every procedure refuses a guest, but the public pairing ones', async () => {
  const answered: string[] = [];
  for (const [path, procedure] of Object.entries<unknown>(appRouter._def.procedures)) {
    if (!isProcedure(procedure)) continue;
    // `confirmed` gets past the hold-to-confirm check, which runs first.
    const refused = await callTRPCProcedure({
      router: appRouter,
      path,
      type: procedure._def.type,
      getRawInput: () => Promise.resolve({ confirmed: true }),
      ctx: { client: { kind: 'guest', deviceId: 1, expiresAt: Date.now() + 60_000 }, config: emptyConfig, db },
      signal: undefined,
      batchIndex: 0,
    }).then(
      () => false,
      (error: unknown) => error instanceof TRPCError && ['UNAUTHORIZED', 'FORBIDDEN'].includes(error.code),
    );
    if (!refused) answered.push(path);
  }
  assert.deepEqual(answered.toSorted(), ['pairing.redeem', 'pairing.redeemNode', 'pairing.session']);
});
