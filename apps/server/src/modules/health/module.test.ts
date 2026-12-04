import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyConfig } from '../../core/config.ts';
import type { Run } from '../../core/exec.ts';
import { buildServer } from '../../server.ts';

process.env.NODE_ENV = 'test';

const BATTERY_SAMPLE = JSON.stringify({
  health: 'GOOD',
  percentage: 82,
  plugged: 'PLUGGED_AC',
  status: 'CHARGING',
  temperature: 31.4,
  current: 450000,
});

void test('health reports role, uptime, freeDiskBytes and omits battery when absent', async (t) => {
  const missingBatteryRun: Run = async () => ({ stdout: '', stderr: '', code: -1 });
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: missingBatteryRun },
  });
  t.after(() => app.close());

  const res = await app.inject({ method: 'GET', url: '/trpc/health' });
  assert.equal(res.statusCode, 200);
  const data = res.json().result.data;
  assert.equal(data.ok, true);
  assert.equal(data.role, 'standalone');
  assert.equal(typeof data.uptime, 'number');
  assert.equal(data.uptime >= 0, true);
  assert.equal(typeof data.freeDiskBytes, 'number');
  assert.equal(data.freeDiskBytes > 0, true);
  assert.equal('battery' in data, false);
});

void test('health reports primary role and battery when termux-battery-status succeeds', async (t) => {
  const batteryRun: Run = async (bin) => {
    if (bin === 'termux-battery-status') return { stdout: BATTERY_SAMPLE, stderr: '', code: 0 };
    return { stdout: '', stderr: '', code: -1 };
  };
  const app = buildServer({
    dbPath: ':memory:',
    config: { ...emptyConfig, server: { ...emptyConfig.server, role: 'primary' } },
    deps: { run: batteryRun },
  });
  t.after(() => app.close());

  const res = await app.inject({ method: 'GET', url: '/trpc/health' });
  assert.equal(res.statusCode, 200);
  const data = res.json().result.data;
  assert.equal(data.ok, true);
  assert.equal(data.role, 'primary');
  assert.equal(typeof data.uptime, 'number');
  assert.equal(typeof data.freeDiskBytes, 'number');
  assert.deepEqual(data.battery, { level: 82, temperatureC: 31.4 });
});
