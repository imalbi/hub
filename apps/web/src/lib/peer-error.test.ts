import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRPCClientError } from '@trpc/client';
import { formatPeerError, isPeerOfflineError } from './peer-error.ts';

const withReason = (message: string, reason?: string) =>
  new TRPCClientError(message, {
    result: { error: { message, code: -32000, data: { code: 'PRECONDITION_FAILED', httpStatus: 412, reason } } },
  });

void test('the PC being off is read from data.reason, never from the text (plan 255 A)', () => {
  assert.equal(isPeerOfflineError(withReason('any text at all', 'peer_offline')), true);
  assert.equal(isPeerOfflineError(withReason('Peer node offline')), false);
  assert.equal(isPeerOfflineError(withReason('x', 'invalid_git_url')), false);
  assert.equal(isPeerOfflineError(new Error('Peer node offline')), false);
  assert.equal(isPeerOfflineError(null), false);
});

void test('only the PC being off gets its own label; other messages are never shown as they are', () => {
  assert.equal(formatPeerError(withReason('x', 'peer_offline'), 'PC spento', 'Errore generico'), 'PC spento');
  assert.equal(formatPeerError(new Error('Sensitive stack'), 'PC spento', 'Errore generico'), 'Errore generico');
  assert.equal(formatPeerError(undefined, 'PC spento', 'Errore generico'), 'Errore generico');
});
