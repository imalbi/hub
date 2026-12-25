import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run } from '../../core/exec.ts';
import { parseBatteryStatus, readBatteryStatus } from './battery.ts';

const SAMPLE = JSON.stringify({
  health: 'GOOD',
  percentage: 82,
  plugged: 'PLUGGED_AC',
  status: 'CHARGING',
  temperature: 31.4,
  current: 450000,
});

void test('parseBatteryStatus parses valid termux-battery-status JSON', () => {
  assert.deepEqual(parseBatteryStatus(SAMPLE), { level: 82, temperatureC: 31.4, charging: true });
});

void test('parseBatteryStatus reads charging from plugged, and leaves it out when absent', () => {
  const reading = { percentage: 50, temperature: 30 };
  assert.equal(parseBatteryStatus(JSON.stringify({ ...reading, plugged: 'UNPLUGGED' }))?.charging, false);
  assert.deepEqual(parseBatteryStatus(JSON.stringify(reading)), { level: 50, temperatureC: 30 });
});

void test('parseBatteryStatus returns null on malformed or incomplete input', () => {
  assert.equal(parseBatteryStatus(''), null);
  assert.equal(parseBatteryStatus('not json'), null);
  assert.equal(parseBatteryStatus('{}'), null);
  assert.equal(parseBatteryStatus(JSON.stringify({ percentage: -1, temperature: 30 })), null);
  assert.equal(parseBatteryStatus(JSON.stringify({ percentage: 101, temperature: 30 })), null);
  assert.equal(parseBatteryStatus(JSON.stringify({ percentage: '82', temperature: 30 })), null);
});

void test('readBatteryStatus calls termux-battery-status with fixed argv and 3s timeout', async () => {
  const calls: Array<{ bin: string; args: string[]; timeoutMs: number | undefined }> = [];
  const fakeRun: Run = async (bin, args, options) => {
    calls.push({ bin, args, timeoutMs: options?.timeoutMs });
    return { stdout: SAMPLE, stderr: '', code: 0 };
  };

  const result = await readBatteryStatus(fakeRun);
  assert.deepEqual(result, { level: 82, temperatureC: 31.4, charging: true });
  assert.deepEqual(calls, [{ bin: 'termux-battery-status', args: [], timeoutMs: 3000 }]);
});

void test('readBatteryStatus returns undefined when binary is absent or times out', async () => {
  const missingRun: Run = async () => ({ stdout: '', stderr: 'not found', code: 127 });
  assert.equal(await readBatteryStatus(missingRun), undefined);

  const timedOutRun: Run = async () => ({ stdout: '', stderr: '', code: -1 });
  assert.equal(await readBatteryStatus(timedOutRun), undefined);
});
