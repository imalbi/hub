import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDb } from '../db/index.ts';
import { devices } from '../db/schema.ts';
import { warnExpiringDevices } from './device-expiry.ts';
import { createInbox } from './inbox.ts';

const DAY = 86_400_000;
const NOW = new Date(2030, 4, 20, 12).getTime();
const TTL = 90;

void test('a phone or a guest is announced once, 14 days before the date it is shut out', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const pushed: string[] = [];
  const inbox = createInbox({ db, now: () => NOW, onInsert: (item) => pushed.push(item.title) });
  const pair = (name: string, expiresInDays: number, scope: 'deck' | 'guest' = 'deck') => {
    const createdAt = new Date(NOW + (expiresInDays - TTL) * DAY);
    db.insert(devices).values({ name, scope, tokenHash: name, createdAt, lastSeenAt: createdAt }).run();
  };
  pair('Telefono di Ada', 14);
  pair('Ospite di Bruno', 2, 'guest');
  pair('Tablet nuovo', 15);
  pair('Telefono vecchio', 0);

  warnExpiringDevices(db, inbox, TTL, NOW);
  // A restart reads the same database: nothing is said twice.
  warnExpiringDevices(db, createInbox({ db, now: () => NOW }), TTL, NOW + DAY / 2);

  const date = (days: number) => new Date(NOW + days * DAY).toLocaleDateString('it-IT');
  assert.deepEqual(pushed.toSorted(), [
    `L'abbinamento di Ospite di Bruno scade il ${date(2)}`,
    `L'abbinamento di Telefono di Ada scade il ${date(14)}`,
  ]);
  assert.equal(inbox.list().length, 2);
  assert.equal(inbox.list()[0]?.link, '/desk/devices');

  // Revoked: the row is gone and nothing new is said, even once it would have entered the window.
  db.delete(devices).run();
  warnExpiringDevices(db, inbox, TTL, NOW + 2 * DAY);
  assert.equal(inbox.list().length, 2);
});
