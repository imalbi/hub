export const PEER_OFFLINE_MESSAGE = 'Peer node offline';

/** True when a tRPC or Error instance carries the fixed peer-offline message. */
export function isPeerOfflineError(error: unknown): boolean {
  return error instanceof Error && error.message === PEER_OFFLINE_MESSAGE;
}

/** Maps the fixed peer-offline error to Italian copy while keeping other errors non-verbatim. */
export function formatPeerError(error: unknown, pcOffLabel: string, fallbackLabel: string): string {
  return isPeerOfflineError(error) ? pcOffLabel : fallbackLabel;
}
