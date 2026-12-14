# Devices and pairing (server)

- Device listing, deck URL and revocation stay loopback-only. Pairing redemption is public, rate limited and exchanges a one-time code for a token; only the hash is stored. Tests use fake addresses and tokens.
- Node codes (`scope: 'node'`) are host only. Owner-desk codes come from the host or a paired owner-desk device (owner, 2026-12-14: an always-on server has no screen); a deck device mints neither. A node code redeemed as `device` (or vice versa) fails with `reason: 'kind'` without counting as a failure, and `pairing.redeemNode` maps it to `BAD_REQUEST` with the same message as `wrong`.
- `pairing.redeemNode` stores `role: 'secondary'` in `peers` with `expiresAt` from `nodeTokenTtlDays`; re-pairing the same `nodeId` replaces the row and closes its sockets via `ctx.nodeSockets.closeAll`. `/node/ws` reads the token from `Authorization` only, never the query string.
