import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRPCClientError } from '@trpc/client';
import {
  classifyApprovalError,
  confirmationData,
  confirmationFailureDetail,
  confirmationLabel,
  confirmationSpeaker,
  formatCountdown,
  isConfirmationDrawnInChat,
  isNoLongerPendingError,
  sortPendingConfirmations,
} from './confirmation-utils.ts';

function trpcError(code: string, message: string, httpStatus: number, reason?: string) {
  return TRPCClientError.from({
    error: { message, code: -32000, data: { code, httpStatus, ...(reason ? { reason } : {}) } },
  });
}

void test('confirmationSpeaker maps internal names to Assistente', () => {
  assert.equal(confirmationSpeaker('assistente', 'Assistente'), 'Assistente');
  assert.equal(confirmationSpeaker('extractor', 'Assistente'), 'Assistente');
  assert.equal(confirmationSpeaker('Claude Code', 'Assistente'), 'Claude Code');
  assert.equal(confirmationSpeaker('Locale', 'Assistente'), 'Locale');
});

void test('confirmationLabel prefers server label and falls back to action', () => {
  assert.equal(confirmationLabel({ label: 'Sospendi PC', action: 'system.suspend' }), 'Sospendi PC');
  assert.equal(confirmationLabel({ label: '   ', action: 'system.suspend' }), 'system.suspend');
  assert.equal(confirmationLabel({ label: undefined, action: 'system.suspend' }), 'system.suspend');
});

void test('sortPendingConfirmations drops proposals and orders by earliest expiry', () => {
  const sorted = sortPendingConfirmations([
    { id: 'late', proposal: false, expiresAt: 300 },
    { id: 'prop', proposal: true, expiresAt: 100 },
    { id: 'early-b', proposal: false, expiresAt: 200 },
    { id: 'early-a', proposal: false, expiresAt: 200 },
  ]);
  assert.deepEqual(
    sorted.map((entry) => entry.id),
    ['early-a', 'early-b', 'late'],
  );
  assert.deepEqual(sortPendingConfirmations(undefined), []);
});

void test('confirmationData hides confirmed flag and detects extra data', () => {
  assert.deepEqual(confirmationData(undefined), { hasData: false, text: '' });
  assert.deepEqual(confirmationData({ confirmed: true }), {
    hasData: false,
    text: JSON.stringify({ confirmed: true }, null, 2),
  });
  assert.deepEqual(confirmationData({ confirmed: true, jobId: 'abc', empty: undefined }), {
    hasData: true,
    text: JSON.stringify({ jobId: 'abc' }, null, 2),
  });
  assert.deepEqual(confirmationData('raw'), { hasData: true, text: '"raw"' });
});

void test('isConfirmationDrawnInChat matches chat and writer thread visibility', () => {
  assert.equal(isConfirmationDrawnInChat({ writer: null, turnId: null }, { chatVisible: true, writer: null }), true);
  assert.equal(isConfirmationDrawnInChat({ writer: null, turnId: null }, { chatVisible: false, writer: null }), false);
  assert.equal(
    isConfirmationDrawnInChat({ writer: 'lavoro', turnId: 4 }, { chatVisible: false, writer: 'lavoro' }),
    true,
  );
  assert.equal(isConfirmationDrawnInChat({ writer: 'lavoro', turnId: 4 }, { chatVisible: true, writer: null }), false);
  assert.equal(
    isConfirmationDrawnInChat({ writer: 'lavoro', turnId: null }, { chatVisible: false, writer: 'lavoro' }),
    false,
  );
  assert.equal(
    isConfirmationDrawnInChat({ writer: 'lavoro', turnId: null }, { chatVisible: true, writer: null }),
    true,
  );
});

void test('formatCountdown renders m:ss and clamps at zero', () => {
  assert.equal(formatCountdown(120_000, 0), '2:00');
  assert.equal(formatCountdown(102_000, 0), '1:42');
  assert.equal(formatCountdown(35_001, 0), '0:36');
  assert.equal(formatCountdown(1_000, 5_000), '0:00');
});

void test('classifyApprovalError marks only no longer pending as expired for non-proposals', () => {
  const gone = trpcError('PRECONDITION_FAILED', 'Confirmation is no longer pending', 412);
  const notConfigured = trpcError('PRECONDITION_FAILED', 'Not configured', 412);
  const serverCrash = trpcError('INTERNAL_SERVER_ERROR', 'Broken', 500);
  const offline = trpcError('PRECONDITION_FAILED', 'Peer node offline', 412, 'peer_offline');
  const conflict = trpcError('CONFLICT', 'Already exists', 409);

  assert.equal(isNoLongerPendingError(gone), true);
  assert.equal(isNoLongerPendingError(notConfigured), false);
  assert.equal(isNoLongerPendingError(new Error('no longer pending')), false);

  assert.equal(classifyApprovalError(offline, false), 'release');
  assert.equal(classifyApprovalError(gone, false), 'expired');
  assert.equal(classifyApprovalError(notConfigured, false), 'failed');
  assert.equal(classifyApprovalError(serverCrash, false), 'failed');
  assert.equal(classifyApprovalError(new Error('network'), false), 'failed');

  assert.equal(classifyApprovalError(conflict, true), 'release');
  assert.equal(classifyApprovalError(gone, true), 'expired');
});

void test('confirmationFailureDetail distinguishes peer offline from generic failure', () => {
  const labels = { offline: 'OFF', generic: 'GEN' };
  const offline = trpcError('PRECONDITION_FAILED', 'Peer node offline', 412, 'peer_offline');
  assert.equal(confirmationFailureDetail(offline, labels), 'OFF');
  assert.equal(confirmationFailureDetail(new Error('boom'), labels), 'GEN');
});
