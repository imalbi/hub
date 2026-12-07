# Devices and pairing (server)

- Device listing, deck URL and revocation stay loopback-only. Pairing redemption is public, rate limited and exchanges a one-time code for a token; only the hash is stored. Tests use fake addresses and tokens.
- Node codes (`scope: 'node'`) and owner-desk codes are host only; a paired device cannot mint either. A node code redeemed as `device` (or vice versa) fails with `reason: 'kind'` without counting as a failure, and `pairing.redeemNode` maps it to `BAD_REQUEST` with the same message as `wrong`.
- `pairing.redeemNode` stores `role: 'secondary'` in `peers` with `expiresAt` from `nodeTokenTtlDays`; re-pairing the same `nodeId` replaces the row and closes its sockets via `ctx.nodeSockets.closeAll`. `/node/ws` reads the token from `Authorization` only, never the query string.
