import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SPILL_THRESHOLD_MIB,
  createLocalEngineMemoryGuard,
  parseCardGttBytes,
  parseFdinfoGttKib,
  parseListeningInodes,
  sumFdinfoGttMib,
  type LocalEngineMemoryReading,
  type LocalEngineMemoryState,
} from './local-engine-memory.ts';

void test('parseFdinfoGttKib extracts drm-memory-gtt and drm-client-id from fdinfo fixtures', () => {
  assert.deepEqual(parseFdinfoGttKib('pos:\t0\nflags:\t02000002\ndrm-client-id:\t7\ndrm-memory-gtt:\t0 KiB\n'), {
    clientId: '7',
    kib: 0,
  });
  assert.deepEqual(parseFdinfoGttKib('drm-client-id:\t12\ndrm-memory-gtt:\t140 KiB\n'), { clientId: '12', kib: 140 });
  assert.deepEqual(parseFdinfoGttKib('drm-client-id:\t42\ndrm-memory-gtt:\t1542068 KiB\n'), {
    clientId: '42',
    kib: 1542068,
  });
  assert.equal(parseFdinfoGttKib('pos:\t0\nflags:\t02\n'), null);
});

void test('sumFdinfoGttMib deduplicates duplicate drm-client-id handles and converts KiB to MiB', () => {
  // Real amdgpu/drm processes can open multiple fds against the same drm-client-id; only count each client once.
  const totalMib = sumFdinfoGttMib([
    'drm-client-id:\t1\ndrm-memory-gtt:\t1542068 KiB\n',
    'drm-client-id:\t1\ndrm-memory-gtt:\t1542068 KiB\n',
    'drm-client-id:\t2\ndrm-memory-gtt:\t140 KiB\n',
  ]);
  assert.equal(totalMib, Math.round((1542068 + 140) / 1024));
  assert.equal(sumFdinfoGttMib(['drm-client-id:\t3\ndrm-memory-gtt:\t0 KiB\n']), 0);
  assert.equal(sumFdinfoGttMib(['pos:\t0\n']), null);
});

void test('parseCardGttBytes and parseListeningInodes parse sysfs and /proc/net/tcp fixtures', () => {
  assert.equal(parseCardGttBytes('1610612736\n'), 1610612736);
  assert.equal(parseCardGttBytes('not-a-number'), null);

  // Port 8080 = 0x1F90, st = 0A (TCP_LISTEN).
  const procNetTcp = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 98765 1 00000000 100 0 0 10 0',
    '   1: 0100007F:1F90 0100007F:9999 01 00000000:00000000 00:00000000 00000000  1000        0 55555 1 00000000 20 0 0 10 0',
    '   2: 0100007F:1054 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1 00000000 100 0 0 10 0',
  ].join('\n');
  assert.deepEqual([...parseListeningInodes(procNetTcp, 8080)], ['98765']);
});

void test('guard stays silent at <= 256 MiB, warns once on spill with MiB only, re-arms on recovery, and rate-limits to 60s', async () => {
  let nowMs = 10_000;
  let reads = 0;
  let nextReading: LocalEngineMemoryReading | null = { processGttMib: 0, cardGttMib: 130 };
  const warns: Array<{ fields: Record<string, unknown>; msg: string }> = [];
  const emitted: LocalEngineMemoryState[] = [];

  const guard = createLocalEngineMemoryGuard({
    now: () => nowMs,
    read: async () => {
      reads += 1;
      return nextReading;
    },
    log: {
      warn: (fields, msg) => {
        warns.push({ fields, msg });
      },
    },
  });

  const controller = new AbortController();
  const sub = (async () => {
    for await (const value of guard.subscribe(controller.signal)) {
      emitted.push(value);
    }
  })();

  assert.deepEqual(guard.read(), { spilled: false, processGttMib: null, cardGttMib: null });

  // Healthy: 0 MiB and exact boundary 256 MiB do not spill.
  await guard.noteUsed();
  assert.equal(reads, 1);
  assert.equal(guard.read().spilled, false);
  assert.equal(warns.length, 0);

  nowMs += 60_000;
  nextReading = { processGttMib: SPILL_THRESHOLD_MIB, cardGttMib: 300 };
  await guard.noteUsed();
  assert.equal(reads, 2);
  assert.equal(guard.read().spilled, false);
  assert.equal(warns.length, 0);

  // Within 60 s window: skipped.
  nowMs += 59_999;
  nextReading = { processGttMib: 1506, cardGttMib: 1800 };
  await guard.noteUsed();
  assert.equal(reads, 2);

  // Past 60 s and above 256 MiB: logs once with MiB values, no paths or hostnames.
  nowMs += 1;
  await guard.noteUsed();
  assert.equal(reads, 3);
  assert.deepEqual(guard.read(), { spilled: true, processGttMib: 1506, cardGttMib: 1800 });
  assert.equal(warns.length, 1);
  assert.equal(warns[0]?.msg, 'local engine spilled to system RAM');
  assert.equal(warns[0]?.fields.processGttMib, 1506);
  assert.equal(warns[0]?.fields.cardGttMib, 1800);
  const serialized = JSON.stringify(warns[0]);
  assert.equal(serialized.includes('/proc'), false);
  assert.equal(serialized.includes('/sys'), false);

  // Still spilled 60 s later: updates readings without logging a second warn line.
  nowMs += 60_000;
  nextReading = { processGttMib: 1510, cardGttMib: 1810 };
  await guard.noteUsed();
  assert.equal(warns.length, 1);

  // Recovery clears spilled and re-arms warn on a later spill.
  nowMs += 60_000;
  nextReading = { processGttMib: 120, cardGttMib: 140 };
  await guard.noteUsed();
  assert.equal(guard.read().spilled, false);

  nowMs += 60_000;
  nextReading = { processGttMib: 512, cardGttMib: 700 };
  await guard.noteUsed();
  assert.equal(guard.read().spilled, true);
  assert.equal(warns.length, 2);

  controller.abort();
  await sub;
  assert.ok(emitted.some((entry) => entry.spilled));
});

void test('guard handles null or throwing readers without crashing or falsely flagging spill', async () => {
  let nowMs = 1_000;
  let shouldThrow = false;
  const guard = createLocalEngineMemoryGuard({
    now: () => nowMs,
    read: async () => {
      if (shouldThrow) throw new Error('EACCES');
      return null;
    },
    log: { warn: () => {} },
  });

  await guard.noteUsed();
  assert.deepEqual(guard.read(), { spilled: false, processGttMib: null, cardGttMib: null });

  nowMs += 60_000;
  shouldThrow = true;
  await guard.noteUsed();
  assert.deepEqual(guard.read(), { spilled: false, processGttMib: null, cardGttMib: null });
});
