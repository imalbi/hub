import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run, RunResult } from '../../core/exec.ts';
import { createAudioLive } from './live.ts';

void test('audio live state recovers from failed reads and preserves valid zero and muted values', async () => {
  let result: RunResult = { stdout: '', stderr: 'Command unavailable', code: -1 };
  const run: Run = (bin) => Promise.resolve(bin === 'pw-dump' ? { stdout: '[]', stderr: '', code: 0 } : result);
  const live = createAudioLive(run, { audio: { outputs: [] } });
  const stream = live.subscribe();
  try {
    const first = await stream.next();
    assert.deepEqual(first.value, { current: null, outputs: [], volume: null, muted: null, micMuted: null });
    result = { stdout: 'Volume: 0.00 [MUTED]', stderr: '', code: 0 };
    const recovered = stream.next();
    await live.notify();
    assert.deepEqual((await recovered).value, { current: null, outputs: [], volume: 0, muted: true, micMuted: true });
    result = { stdout: 'Volume: 0.35', stderr: '', code: 0 };
    const unmuted = stream.next();
    await live.notify();
    assert.deepEqual((await unmuted).value, {
      current: null,
      outputs: [],
      volume: 0.35,
      muted: false,
      micMuted: false,
    });
  } finally {
    await stream.return();
  }
});
