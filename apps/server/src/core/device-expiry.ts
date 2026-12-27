import type { Db } from '../db/index.ts';
import { devices } from '../db/schema.ts';
import { deviceTokenExpiresAt } from './auth.ts';
import type { Inbox } from './inbox.ts';
import { deviceTokenExpiring } from './node-copy.ts';

export const EXPIRY_NOTICE_MS = 14 * 86_400_000;

/** Once per device and date: the Inbox keeps one item per key, restarts included, and it reaches the phone as a push. */
export function warnExpiringDevices(db: Db, inbox: Pick<Inbox, 'write'>, ttlDays: number, now = Date.now()) {
  for (const { id, name, createdAt } of db.select().from(devices).all()) {
    const expiresAt = deviceTokenExpiresAt(createdAt, ttlDays);
    if (expiresAt <= now || expiresAt - now > EXPIRY_NOTICE_MS) continue;
    inbox.write({
      writer: 'devices',
      ...deviceTokenExpiring(name, expiresAt),
      link: '/desk/devices',
      dedupeKey: `device-token:${id}:${expiresAt}`,
    });
  }
}
