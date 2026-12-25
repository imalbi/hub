import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { hashToken, resolveClient, resolveGuest } from './core/auth.ts';
import { emptyConfig } from './core/config.ts';
import { openDb } from './db/index.ts';
import { devices } from './db/schema.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';

process.env.NODE_ENV = 'test';
const LAN = '192.0.2.42';
const codeSchema = z.object({ result: z.object({ data: z.object({ code: z.string() }) }) });
const tokenSchema = z.object({ result: z.object({ data: z.object({ token: z.string(), scope: z.string() }) }) });

// The probe module is the real thing: one guest procedure beside one for the owner.
const PROBE = `
import { defineModule } from '${new URL('./core/module.ts', import.meta.url).href}';
import { guestProcedure, protectedProcedure, router } from '${new URL('./core/trpc.ts', import.meta.url).href}';
export default defineModule({
  name: 'probe',
  create: () => ({
    router: router({ forGuest: guestProcedure.query(() => 'hello'), forDevices: protectedProcedure.query(() => 'secret') }),
  }),
});
`;

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'hub-guest-'));
  await mkdir(join(root, 'modules', 'probe'), { recursive: true });
  await writeFile(join(root, 'modules', 'probe', 'server.ts'), PROBE);
  const dbPath = join(root, 'hub.db');
  const app = buildServer({
    dbPath,
    deps: { run: createFakeDesktop() },
    config: emptyConfig,
    moduleRoots: [join(root, 'modules')],
  });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  await app.ready();
  const call = (method: 'GET' | 'POST', path: string, token?: string, input?: object) =>
    app.inject({
      method,
      url: `/trpc/${path}${method === 'GET' && input ? `?input=${encodeURIComponent(JSON.stringify(input))}` : ''}`,
      remoteAddress: token === undefined ? '127.0.0.1' : LAN,
      headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
      ...(method === 'POST' && { payload: input ?? {} }),
    });
  async function pair(scope: 'guest' | 'deck') {
    const code = codeSchema.parse((await call('POST', 'pairing.createCode', undefined, { scope })).json()).result.data
      .code;
    const answer = await call('POST', 'pairing.redeem', '', { code, deviceName: 'Telefono di prova' });
    return tokenSchema.parse(answer.json()).result.data;
  }
  return { app, call, pair, dbPath };
}

void test('a guest reaches guest procedures only, whatever the module', async (t) => {
  const { app, call, pair } = await setup(t);
  const { token, scope } = await pair('guest');
  assert.equal(scope, 'guest');
  assert.deepEqual((await call('GET', 'pairing.session', token)).json().result.data, { kind: 'guest' });
  assert.equal((await call('GET', 'probe.forGuest', token)).json().result.data, 'hello');
  // 403, not 401: a 401 makes the page forget its token, and one stray call would unpair the phone.
  assert.equal((await call('GET', 'probe.forDevices', token)).statusCode, 403);

  // Neither the owner nor another device passes for a guest.
  const deck = await pair('deck');
  assert.equal((await call('GET', 'probe.forGuest')).statusCode, 403);
  assert.equal((await call('GET', 'probe.forGuest', deck.token)).statusCode, 403);
  assert.equal((await call('GET', 'probe.forDevices', deck.token)).statusCode, 200);

  for (const url of ['/files/any', '/m/probe/any'])
    assert.ok(
      [401, 404].includes(
        (await app.inject({ url, remoteAddress: LAN, headers: { authorization: `Bearer ${token}` } })).statusCode,
      ),
      url,
    );
  const upload = await app.inject({
    method: 'POST',
    url: '/files',
    remoteAddress: LAN,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'multipart/form-data; boundary=x' },
    payload: '--x--',
  });
  assert.equal(upload.statusCode, 401);
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/mcp',
        remoteAddress: LAN,
        headers: { authorization: `Bearer ${token}` },
      })
    ).statusCode,
    401,
  );
});

void test('a guest token is never a device, and a revoked or expired one is nothing', async (t) => {
  const { call, pair, dbPath } = await setup(t);
  const { token } = await pair('guest');
  const db = openDb(dbPath);
  t.after(() => db.$client.close());
  const peer = { socket: { remoteAddress: LAN }, headers: {} };
  const no = () => false;
  assert.deepEqual(await resolveClient(db, no, peer, token), { kind: 'anonymous' });
  assert.equal((await resolveGuest(db, peer, token))?.kind, 'guest');

  // Even a guest row written with a device's hash does not become a device.
  await db
    .update(devices)
    .set({ tokenHash: hashToken(token) })
    .where(eq(devices.scope, 'guest'));
  assert.deepEqual(await resolveClient(db, no, peer, token), { kind: 'anonymous' });
  assert.equal(await resolveGuest(db, peer, token), null);

  const second = await pair('guest');
  await db.update(devices).set({ createdAt: new Date(Date.now() - 91 * 86_400_000) });
  assert.equal(await resolveGuest(db, peer, second.token), null);
  assert.equal((await call('GET', 'probe.forGuest', second.token)).statusCode, 401);

  const third = await pair('guest');
  const list = z
    .object({ result: z.object({ data: z.array(z.object({ id: z.number(), scope: z.string() })) }) })
    .parse((await call('GET', 'devices.list')).json()).result.data;
  assert.equal(list.at(-1)?.scope, 'guest');
  await call('POST', 'devices.revoke', undefined, { id: list.at(-1)?.id, confirmed: true });
  assert.equal((await call('GET', 'probe.forGuest', third.token)).statusCode, 401);
});
