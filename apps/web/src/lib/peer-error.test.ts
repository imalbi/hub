import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRPCClientError } from '@trpc/client';
import { formatPeerError, isPeerOfflineError, PEER_OFFLINE_MESSAGE } from './peer-error.ts';

void test('isPeerOfflineError and formatPeerError map Peer node offline to pcOffLabel and hide other raw messages', () => {
  assert.equal(isPeerOfflineError(new Error(PEER_OFFLINE_MESSAGE)), true);
  assert.equal(isPeerOfflineError(new TRPCClientError(PEER_OFFLINE_MESSAGE)), true);
  assert.equal(isPeerOfflineError(new Error('Ollama failed')), false);
  assert.equal(isPeerOfflineError(PEER_OFFLINE_MESSAGE), false);
  assert.equal(isPeerOfflineError(null), false);

  assert.equal(formatPeerError(new Error(PEER_OFFLINE_MESSAGE), 'PC spento', 'Errore generico'), 'PC spento');
  assert.equal(formatPeerError(new TRPCClientError(PEER_OFFLINE_MESSAGE), 'PC spento', 'Errore generico'), 'PC spento');
  assert.equal(formatPeerError(new Error('Sensitive stack'), 'PC spento', 'Errore generico'), 'Errore generico');
  assert.equal(formatPeerError(new Error(''), 'PC spento', 'Errore generico'), 'Errore generico');
  assert.equal(formatPeerError(undefined, 'PC spento', 'Errore generico'), 'Errore generico');
});
