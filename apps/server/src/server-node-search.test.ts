import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { emptyConfig } from './core/config.ts';
import { defineModule } from './core/module.ts';
import { router } from './core/trpc.ts';
import { buildServer } from './server.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

const searchBarResultSchema = z.object({
  online: z.boolean(),
  rows: z.array(
    z.object({
      module: z.string(),
      title: z.string(),
      excerpt: z.string(),
      day: z.string().nullable(),
      href: z.string(),
    }),
  ),
});

function makeFixtureModule() {
  return defineModule({
    name: 'notesdemo',
    create: () => ({
      router: router({}),
      search: {
        rows: () => [
          {
            id: 'r1',
            title: 'Appunti entalpia',
            text: 'Definizione di entalpia per la prova',
            day: '2026-12-20',
            href: '/desk?module=notesdemo&id=r1',
          },
          {
            id: 'r2',
            title: 'Pagina esterna',
            text: 'Contiene entalpia ma link non valido',
            day: '2026-12-21',
            href: 'https://evil.example/desk',
          },
        ],
      },
    }),
  });
}

void test('A2: secondary search.bar asks primary, drops foreign href, includes closed modules, and returns offline when link is down', async (t) => {
  const fx = await startNodePairFixture(t, {
    testModules: [makeFixtureModule()],
    primaryAssistant: {
      ...emptyConfig.assistant,
      enabled: false,
    },
  });

  // Ensure the primary serves search.bar even with no local index on secondary.
  const hit = await fx.secondaryCall('GET', 'search.bar', { query: 'entalpia' });
  assert.equal(hit.ok, true);
  const parsed = searchBarResultSchema.parse(hit.data);
  assert.equal(parsed.online, true);
  assert.deepEqual(
    parsed.rows.map((r) => ({ module: r.module, title: r.title, href: r.href })),
    [{ module: 'notesdemo', title: 'Appunti entalpia', href: '/desk?module=notesdemo&id=r1' }],
  );

  // Extra fields are rejected by strict input validation.
  const bad = await fx.secondaryCall('GET', 'search.bar', { query: 'entalpia', limit: 20 });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'BAD_REQUEST');

  // Stop primary: secondary reports offline as a 200 answer, never an error.
  await fx.stopPrimary();
  const offline = await fx.secondaryCall('GET', 'search.bar', { query: 'entalpia' });
  assert.equal(offline.ok, true);
  assert.deepEqual(searchBarResultSchema.parse(offline.data), { online: false, rows: [] });
});

void test('A3: search.bar allows loopback owner, refuses paired devices, agents, MCP, and stays out of registry', async (t) => {
  const app = buildServer({
    dbPath: ':memory:',
    deps: { run: createFakeDesktop(), testModules: [makeFixtureModule()] },
    config: {
      ...emptyConfig,
      privacy: { closedToAssistant: ['notesdemo'] },
      mcp: { enabled: true, client: 'claude', closedModules: ['notesdemo'] },
    },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  const addr = app.server.address();
  assert.ok(addr && typeof addr === 'object');

  // Loopback owner succeeds even when module is closed to agents and assistant.
  const okRes = await app.inject({
    method: 'GET',
    url: `/trpc/search.bar?input=${encodeURIComponent(JSON.stringify({ query: 'entalpia' }))}`,
  });
  assert.equal(okRes.statusCode, 200);
  const okData = searchBarResultSchema.parse(okRes.json().result.data);
  assert.equal(okData.online, true);
  assert.equal(okData.rows.length, 1);
  assert.equal(okData.rows[0]?.module, 'notesdemo');

  // Pair a deck device and an owner-desk device.
  async function pairDevice(scope: 'deck' | 'owner-desk', name: string): Promise<string> {
    const codeRes = await app.inject({
      method: 'POST',
      url: '/trpc/pairing.createCode',
      headers: { 'content-type': 'application/json' },
      payload: { scope },
    });
    const code = z.object({ code: z.string() }).parse(codeRes.json().result.data).code;
    const redeemRes = await app.inject({
      method: 'POST',
      url: '/trpc/pairing.redeem',
      headers: { 'content-type': 'application/json' },
      payload: { code, deviceName: name },
      remoteAddress: '192.0.2.2',
    });
    assert.equal(redeemRes.statusCode, 200);
    return z.object({ token: z.string() }).parse(redeemRes.json().result.data).token;
  }

  const deckToken = await pairDevice('deck', 'Deck Test');
  const deskToken = await pairDevice('owner-desk', 'Desk Test');

  for (const token of [deckToken, deskToken]) {
    const res = await app.inject({
      method: 'GET',
      url: `/trpc/search.bar?input=${encodeURIComponent(JSON.stringify({ query: 'entalpia' }))}`,
      remoteAddress: '192.0.2.2',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 403);
  }

  // Create an agent token and verify refusal.
  const agentRes = await app.inject({
    method: 'POST',
    url: '/trpc/agents.create',
    headers: { 'content-type': 'application/json' },
    payload: { name: 'Test Agent' },
  });
  assert.equal(agentRes.statusCode, 200);
  const agentToken = z.object({ token: z.string() }).parse(agentRes.json().result.data).token;

  const agentCall = await app.inject({
    method: 'GET',
    url: `/trpc/search.bar?input=${encodeURIComponent(JSON.stringify({ query: 'entalpia' }))}`,
    remoteAddress: '192.0.2.3',
    headers: { authorization: `Bearer ${agentToken}` },
  });
  // Agent tokens are not accepted on /trpc (401); they are only accepted on /mcp (tested below).
  assert.equal(agentCall.statusCode, 401);

  // Not listed in registry.list.
  const regRes = await app.inject('/trpc/registry.list');
  assert.equal(regRes.statusCode, 200);
  const actions = z.array(z.object({ path: z.string() })).parse(regRes.json().result.data);
  assert.equal(
    actions.some((action) => action.path === 'search.bar'),
    false,
  );

  // Not listed in or callable via MCP.
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${agentToken}` } },
  });
  const mcp = new Client({ name: 'test-client', version: '1.0.0' });
  await mcp.connect(transport);
  t.after(() => mcp.close());

  const tools = await mcp.listTools();
  assert.equal(
    tools.tools.some((tool) => tool.name.includes('search') && tool.name.includes('bar')),
    false,
  );
  const callRes = await mcp.callTool({ name: 'search_bar', arguments: { query: 'entalpia' } });
  assert.equal(callRes.isError, true);
});
