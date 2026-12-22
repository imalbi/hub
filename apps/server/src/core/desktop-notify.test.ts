import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { emptyConfig } from './config.ts';
import { createDesktopNotify } from './desktop-notify.ts';
import { defineModule } from './module.ts';
import { protectedProcedure, router } from './trpc.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { startNodePairFixture, type RecordedRun } from '../testing/node-pair-fixture.ts';
import { buildServer } from '../server.ts';

function notifyCalls(calls: readonly RecordedRun[]) {
  return calls.filter((call) => call.cmd === 'notify-send' || call.cmd === 'pw-play');
}

async function waitFor<T>(fn: () => T, predicate: (value: T) => boolean, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (predicate(value)) return value;
    await sleep(10);
  }
  throw new Error('Timed out waiting for notification');
}

void test(
  'createDesktopNotify sends notify-send and optional chime on standalone and secondary, logging failures',
  { timeout: 5000 },
  async () => {
    for (const role of ['standalone', 'secondary'] as const) {
      const notifications: string[][] = [];
      const sounds: string[] = [];
      const warnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
      const run = createFakeDesktop({ notifications, sounds });
      const desktopNotify = createDesktopNotify({
        role,
        run,
        chimePath: '/fake/chime.wav',
        log: { warn: (obj, msg) => warnings.push({ obj, msg }) },
        notifyRemote: () => {
          throw new Error(`${role} must not call notifyRemote`);
        },
      });

      assert.equal(desktopNotify.notify({ title: 'Pausa', body: 'Inizia ora.', sound: true }), true);
      await waitFor(
        () => notifications.length + sounds.length,
        (total) => total === 2,
      );
      assert.deepEqual(notifications, [['--app-name', 'Hub', '--', 'Pausa', 'Inizia ora.']]);
      assert.deepEqual(sounds, ['/fake/chime.wav']);

      assert.equal(desktopNotify.notify({ title: 'Silenzio', body: 'Senza suono.', sound: false }), true);
      await waitFor(
        () => notifications.length,
        (count) => count === 2,
      );
      await sleep(20);
      assert.deepEqual(sounds, ['/fake/chime.wav']);
      assert.equal(warnings.length, 0);
    }

    const warnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const failing = createDesktopNotify({
      role: 'standalone',
      run: async () => ({ stdout: '', stderr: 'missing', code: -1 }),
      chimePath: '/fake/chime.wav',
      log: { warn: (obj, msg) => warnings.push({ obj, msg }) },
      notifyRemote: () => true,
    });
    assert.equal(failing.notify({ title: 'Errore', body: 'Ignorato.', sound: true }), true);
    await waitFor(
      () => warnings.length,
      (count) => count === 2,
    );
    assert.equal(warnings[0]?.obj.bin, 'notify-send');
    assert.equal(warnings[1]?.obj.bin, 'pw-play');
  },
);

void test(
  'createDesktopNotify delegates primary to notifyRemote and returns false when offline',
  { timeout: 5000 },
  () => {
    const calls: Array<{ title: string; body: string; sound: boolean }> = [];
    let online = true;
    const runCalls: string[] = [];
    const desktopNotify = createDesktopNotify({
      role: 'primary',
      run: async (bin) => {
        runCalls.push(bin);
        return { stdout: '', stderr: '', code: 0 };
      },
      chimePath: '/fake/chime.wav',
      log: { warn: () => {} },
      notifyRemote: (notification) => {
        if (!online) return false;
        calls.push(notification);
        return true;
      },
    });

    assert.equal(desktopNotify.notify({ title: 'Focus', body: 'Finito.', sound: true }), true);
    online = false;
    assert.equal(desktopNotify.notify({ title: 'Focus', body: 'Offline.', sound: false }), false);
    assert.deepEqual(calls, [{ title: 'Focus', body: 'Finito.', sound: true }]);
    assert.deepEqual(runCalls, []);
  },
);

void test(
  'buildServer provides desktopNotify for standalone, secondary, primary online, and primary offline',
  { timeout: 10_000 },
  async (t) => {
    function makeProbe(runsOn?: 'any') {
      return defineModule({
        name: 'notifyprobe',
        ...(runsOn ? { runsOn } : {}),
        create: ({ desktopNotify }) => ({
          router: router({
            send: protectedProcedure.mutation(() => desktopNotify({ title: 'Prova', body: 'Corpo', sound: true })),
          }),
        }),
      });
    }

    for (const role of ['standalone', 'secondary'] as const) {
      const notifications: string[][] = [];
      const sounds: string[] = [];
      const app = buildServer({
        dbPath: ':memory:',
        deps: {
          run: createFakeDesktop({ notifications, sounds }),
          testModules: [makeProbe(role === 'secondary' ? 'any' : undefined)],
        },
        config: {
          ...emptyConfig,
          server: {
            ...emptyConfig.server,
            role,
            ...(role === 'secondary'
              ? { nodeId: 'pc-sec', primary: { url: 'http://127.0.0.1:4180', reconnectMs: 5000 } }
              : {}),
          },
        },
      });
      t.after(() => app.close());
      const res = await app.inject({
        method: 'POST',
        url: '/trpc/notifyprobe.send',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(res.json(), { result: { data: true } });
      await waitFor(
        () => notifications.length + sounds.length,
        (total) => total === 2,
      );
      assert.deepEqual(notifications, [['--app-name', 'Hub', '--', 'Prova', 'Corpo']]);
      assert.equal(sounds.length, 1);
      assert.match(sounds[0] ?? '', /chime\.wav$/);
    }

    const fx = await startNodePairFixture(t, { testModules: [makeProbe()] });
    const onlineRes = await fx.primaryCall('POST', 'notifyprobe.send');
    assert.equal(onlineRes.ok, true);
    assert.equal(onlineRes.data, true);
    const delivered = await waitFor(
      () => notifyCalls(fx.secondaryRunCalls),
      (calls) => calls.some((call) => call.cmd === 'notify-send') && calls.some((call) => call.cmd === 'pw-play'),
    );
    assert.equal(delivered[0]?.cmd, 'notify-send');
    assert.deepEqual(delivered[0]?.args, ['--app-name', 'Hub', '--', 'Prova', 'Corpo']);
    assert.equal(delivered[1]?.cmd, 'pw-play');
    assert.match(delivered[1]?.args[0] ?? '', /chime\.wav$/);
    assert.deepEqual(notifyCalls(fx.primaryRunCalls), []);

    await fx.stopSecondary();
    await fx.waitForPeerOnline(false);
    const offlineRes = await fx.primaryCall('POST', 'notifyprobe.send');
    assert.equal(offlineRes.ok, true);
    assert.equal(offlineRes.data, false);
    assert.deepEqual(notifyCalls(fx.primaryRunCalls), []);
  },
);

void test('a command that throws is logged and never becomes an unhandled rejection', async () => {
  const warned: unknown[] = [];
  const desktop = createDesktopNotify({
    role: 'standalone',
    run: () => Promise.reject(new Error('spawn failed')),
    chimePath: '/chime.wav',
    log: { warn: (fields) => warned.push(fields) },
    notifyRemote: () => false,
  });
  await desktop.sendLocal({ title: 'Titolo', body: 'Testo', sound: true });
  assert.equal(desktop.notify({ title: 'Titolo', body: 'Testo', sound: false }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(warned, [{ bin: 'notify-send' }, { bin: 'pw-play' }, { bin: 'notify-send' }]);
});
