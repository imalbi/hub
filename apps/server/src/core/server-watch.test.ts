import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { openDb } from '../db/index.ts';
import type { BatteryStatus } from '../modules/health/battery.ts';
import { createBackup, type BackupState } from './backup.ts';
import { createInbox } from './inbox.ts';
import { startServerWatch } from './server-watch.ts';

const GIB = 1024 ** 3;
const HOUR = 3_600_000;

function setup() {
  const db = openDb(':memory:');
  let nowMs = new Date(2030, 4, 20, 12).getTime();
  const inbox = createInbox({ db, now: () => nowMs });
  const world: {
    battery: BatteryStatus | undefined;
    free: number | undefined;
    copy: BackupState;
    lastGood: number | undefined;
    uptime: number;
    broken: boolean;
    stateReads: number;
    warnings: number;
  } = {
    battery: { level: 80, temperatureC: 30 },
    free: 50 * GIB,
    copy: { status: 'off' },
    lastGood: undefined,
    uptime: 60,
    broken: false,
    stateReads: 0,
    warnings: 0,
  };
  const watcher = () =>
    startServerWatch(
      {
        inbox,
        readBattery: async () => {
          if (world.broken) throw new Error('boom');
          return world.battery;
        },
        readFreeDisk: async () => world.free,
        backup: {
          state: async () => {
            world.stateReads++;
            return world.copy;
          },
          lastGood: async () => world.lastGood,
        },
        uptime: () => world.uptime,
        now: () => nowMs,
        log: { warn: () => void world.warnings++ },
      },
      () => () => {},
    );
  let { check } = watcher();
  return {
    world,
    now: () => nowMs,
    async tick(times = 1, stepMs = 600_000) {
      for (let i = 0; i < times; i++) {
        nowMs += stepMs;
        await check();
      }
    },
    restart() {
      ({ check } = watcher());
    },
    items: () => inbox.list().toReversed(),
  };
}

void test('battery: two checks in a row, hysteresis, clear and a new episode', async () => {
  const t = setup();
  t.world.battery = { level: 25, temperatureC: 30 };
  await t.tick();
  assert.equal(t.items().length, 0);
  await t.tick(3);
  assert.equal(t.items().length, 1);
  const [item] = t.items();
  assert.equal(item?.writer, 'system');
  assert.equal(item?.link, '/desk/system');
  assert.equal(item?.title, 'Batteria del server al 25%');
  assert.equal(item?.summary, 'Non si sta ricaricando. Controlla che sia collegato alla corrente.');
  t.world.battery = { level: 34, temperatureC: 30 };
  await t.tick();
  assert.equal(t.items()[0]?.outcome, null);
  t.world.battery = { level: 35, temperatureC: 30 };
  await t.tick();
  assert.equal(t.items()[0]?.outcome, 'Rientrato');
  t.world.battery = { level: 10, temperatureC: 30 };
  await t.tick(2);
  assert.equal(t.items().length, 2);
});

void test('battery: a single bad check, a charging phone and a level above 25 write nothing', async () => {
  const t = setup();
  t.world.battery = { level: 26, temperatureC: 30 };
  await t.tick(2);
  t.world.battery = { level: 20, temperatureC: 30 };
  await t.tick();
  t.world.battery = { level: 80, temperatureC: 30 };
  await t.tick();
  t.world.battery = { level: 20, temperatureC: 30, charging: true };
  await t.tick(3);
  assert.equal(t.items().length, 0);
});

void test('heat and disk thresholds with hysteresis', async () => {
  const t = setup();
  t.world.battery = { level: 80, temperatureC: 45 };
  t.world.free = 1.5 * GIB;
  await t.tick(2);
  assert.deepEqual(
    t.items().map((i) => [i.title, i.summary]),
    [
      ['Il server è caldo: 45 °C', 'Spostalo in un posto più fresco o scollegalo dal caricatore per un po\u0027.'],
      ['Spazio quasi finito sul server', 'Restano 1,5 GB liberi.'],
    ],
  );
  t.world.battery = { level: 80, temperatureC: 40.1 };
  t.world.free = 3 * GIB;
  await t.tick();
  assert.deepEqual(
    t.items().map((i) => i.outcome),
    [null, null],
  );
  t.world.battery = { level: 80, temperatureC: 40 };
  t.world.free = 3.1 * GIB;
  await t.tick();
  assert.deepEqual(
    t.items().map((i) => i.outcome),
    ['Rientrato', 'Rientrato'],
  );
});

void test('a restart does not write an open episode again, and it can still clear it', async () => {
  const t = setup();
  t.world.free = GIB;
  await t.tick(2);
  t.restart();
  await t.tick(3);
  assert.equal(t.items().length, 1);
  t.restart();
  t.world.free = 10 * GIB;
  await t.tick();
  assert.equal(t.items()[0]?.outcome, 'Rientrato');
});

void test('a missing battery or a failed disk read is no problem and clears nothing', async () => {
  const t = setup();
  t.world.battery = undefined;
  t.world.free = undefined;
  await t.tick(3);
  assert.equal(t.items().length, 0);
  t.world.battery = { level: 5, temperatureC: 50 };
  t.world.free = GIB;
  await t.tick(2);
  t.world.battery = undefined;
  t.world.free = undefined;
  await t.tick(2);
  assert.deepEqual(
    t.items().map((i) => i.outcome),
    [null, null, null],
  );
});

void test('copy: failed at once, read once an hour, cleared by a fresh ok', async () => {
  const t = setup();
  t.world.copy = { status: 'failed', error: 'x' };
  t.world.lastGood = new Date(2030, 4, 17, 3).getTime();
  await t.tick();
  assert.equal(t.items()[0]?.title, 'La copia dei dati non è riuscita');
  assert.equal(t.items()[0]?.summary, "L'ultima copia buona è del 17 maggio.");
  await t.tick(5);
  assert.equal(t.world.stateReads, 1);
  await t.tick();
  assert.equal(t.world.stateReads, 2);
  assert.equal(t.items().length, 1);
  t.world.copy = { status: 'ok', at: t.now(), date: '2030-05-20', copies: 1, bytes: 1 };
  await t.tick(1, HOUR);
  assert.equal(t.items()[0]?.outcome, 'Rientrato');
});

void test('copy: stale ok, never after a day of uptime, off never', async () => {
  const stale = setup();
  stale.world.copy = { status: 'ok', at: stale.now() - 37 * HOUR, date: 'x', copies: 1, bytes: 1 };
  await stale.tick();
  assert.match(stale.items()[0]?.summary ?? '', /^L'ultima copia buona è del /);

  const never = setup();
  never.world.copy = { status: 'never' };
  never.world.uptime = 23 * 3600;
  await never.tick();
  assert.equal(never.items().length, 0);
  never.world.uptime = 25 * 3600;
  await never.tick(1, HOUR);
  assert.equal(never.items()[0]?.summary, "Non c'è ancora nessuna copia.");
  never.world.copy = { status: 'off' };
  await never.tick(1, HOUR);
  assert.equal(never.items()[0]?.outcome, null);

  const off = setup();
  off.world.uptime = 100 * 3600;
  await off.tick(1, HOUR);
  assert.equal(off.items().length, 0);
});

void test('a throwing reader is logged and does not stop the other checks', async () => {
  const t = setup();
  t.world.broken = true;
  t.world.free = GIB;
  await t.tick(2);
  assert.equal(t.world.warnings, 2);
  assert.equal(t.items().length, 1);
  t.world.broken = false;
  t.world.battery = { level: 5, temperatureC: 30 };
  await t.tick(2);
  assert.equal(t.items().length, 2);
});

void test('lastGood skips a broken newest copy', async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-watch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const core = new DatabaseSync(':memory:');
  core.exec('CREATE TABLE t (x)');
  let day = 17;
  const service = createBackup({ dbPath: join(dir, 'hub.db'), core, now: () => new Date(2030, 4, day, 3) });
  assert.equal(await service.lastGood(), undefined);
  await service.run();
  const first = await service.lastGood();
  assert.ok(first);
  day = 18;
  await service.run();
  await writeFile(join(service.folder, '2030-05-18', 'hub.db'), 'broken');
  assert.equal(await service.lastGood(), first);
});
