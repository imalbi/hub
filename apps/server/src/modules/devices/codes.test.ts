import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { createPairingCodes } from './codes.ts';

afterEach(() => mock.timers.reset());

const ADDRESS = '192.0.2.20';

void test('a code is six digits, redeems once, and carries its scope', () => {
  const codes = createPairingCodes();
  const created = codes.create();
  assert.match(created.code, /^\d{6}$/);
  assert.equal(created.scope, 'deck');
  assert.deepEqual(codes.redeem(ADDRESS, created.code), { ok: true, scope: 'deck' });
  assert.deepEqual(codes.redeem(ADDRESS, created.code), { ok: false, reason: 'wrong' });

  const owner = codes.create('owner-desk');
  assert.equal(owner.scope, 'owner-desk');
  assert.deepEqual(codes.redeem(ADDRESS, owner.code), { ok: true, scope: 'owner-desk' });
});

void test('a code expires after 120 seconds', () => {
  mock.timers.enable({ apis: ['Date'], now: 0 });
  const codes = createPairingCodes();
  const { code, expiresAt } = codes.create();
  assert.equal(expiresAt, 120_000);
  mock.timers.tick(119_999);
  assert.deepEqual(codes.redeem(ADDRESS, code), { ok: true, scope: 'deck' });
  const second = codes.create().code;
  mock.timers.tick(120_000);
  assert.deepEqual(codes.redeem(ADDRESS, second), { ok: false, reason: 'wrong' });
});

void test('a new code replaces the old one', () => {
  const codes = createPairingCodes();
  const first = codes.create().code;
  let second = codes.create().code;
  while (second === first) second = codes.create().code;
  assert.deepEqual(codes.redeem(ADDRESS, first), { ok: false, reason: 'wrong' });
  assert.deepEqual(codes.redeem(ADDRESS, second), { ok: true, scope: 'deck' });
});

void test('without an active code every attempt is wrong', () => {
  assert.deepEqual(createPairingCodes().redeem(ADDRESS, '000000'), { ok: false, reason: 'wrong' });
});

void test('five failures lock the address out for the rest of the minute, even for the right code', () => {
  mock.timers.enable({ apis: ['Date'], now: 0 });
  const codes = createPairingCodes();
  const { code } = codes.create();
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) assert.deepEqual(codes.redeem(ADDRESS, wrong), { ok: false, reason: 'wrong' });
  assert.deepEqual(codes.redeem(ADDRESS, code), { ok: false, reason: 'limited' });
  // Another address is not affected.
  assert.deepEqual(codes.redeem('192.0.2.21', wrong), { ok: false, reason: 'wrong' });
  mock.timers.tick(60_000);
  assert.deepEqual(codes.redeem(ADDRESS, code), { ok: true, scope: 'deck' });
});

void test('ten wrong attempts across distinct addresses burn the active code', () => {
  const codes = createPairingCodes();
  const { code } = codes.create();
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 1; i <= 10; i++) assert.deepEqual(codes.redeem(`192.0.2.${i}`, wrong), { ok: false, reason: 'wrong' });
  assert.deepEqual(codes.redeem('192.0.2.99', code), { ok: false, reason: 'wrong' });
});

void test('IPv6 hosts share a /64 rate-limit bucket and IPv4-mapped IPv6 shares its IPv4 bucket', () => {
  const codes = createPairingCodes();
  const { code } = codes.create();
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 1; i <= 5; i++)
    assert.deepEqual(codes.redeem(`2001:db8:1:2::${i}`, wrong), { ok: false, reason: 'wrong' });
  assert.deepEqual(codes.redeem('2001:db8:1:2::6', code), { ok: false, reason: 'limited' });
  assert.deepEqual(codes.redeem('2001:db8:1:3::1', wrong), { ok: false, reason: 'wrong' });

  for (let i = 0; i < 5; i++)
    assert.deepEqual(codes.redeem('::ffff:192.0.2.50', wrong), { ok: false, reason: 'wrong' });
  assert.deepEqual(codes.redeem('192.0.2.50', code), { ok: false, reason: 'limited' });
});
