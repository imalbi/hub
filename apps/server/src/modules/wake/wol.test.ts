import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMagicPacket } from './wol.ts';

void test('buildMagicPacket produces byte-exact 102-byte Wake-on-LAN payload', () => {
  const colon = buildMagicPacket('00:00:5e:00:53:01');
  const dash = buildMagicPacket('00-00-5E-00-53-01');
  assert.equal(colon.length, 102);
  assert.deepEqual(colon, dash);

  const expected = Buffer.from('ffffffffffff' + '00005e005301'.repeat(16), 'hex');
  assert.deepEqual(colon, expected);
});

void test('buildMagicPacket rejects invalid MAC addresses', () => {
  for (const mac of ['', '00:00:5e:00:53', 'zz:00:5e:00:53:01', '00:00:5e:00:53:01:02']) {
    assert.throws(() => buildMagicPacket(mac), /Invalid MAC address/);
  }
});
