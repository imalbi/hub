import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { assistantActions } from './core/assistant.ts';
import { emptyConfig } from './core/config.ts';
import { listActions } from './core/registry.ts';
import { protectedProcedure, router } from './core/trpc.ts';
import { startNodePairFixture } from './testing/node-pair-fixture.ts';

process.env.NODE_ENV = 'test';

const actionListSchema = z.array(z.object({ path: z.string() }));

async function listMcpToolNames(
  primary: Awaited<ReturnType<typeof startNodePairFixture>>['primary'],
): Promise<string[]> {
  const client = new Client({ name: 'test-b11', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
    fetch: async (_input, init) => {
      const headers = Object.fromEntries(new Headers(init?.headers));
      const result = await primary.inject({
        method: init?.method === 'POST' ? 'POST' : 'GET',
        url: '/mcp',
        headers,
        payload: typeof init?.body === 'string' ? init.body : undefined,
      });
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(result.headers)) {
        if (value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : String(value));
      }
      return new Response(result.body || null, { status: result.statusCode, headers: responseHeaders });
    },
  });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    return tools.map((tool) => tool.name);
  } finally {
    await client.close();
  }
}

void test('B11: listActions and assistantActions filter hidden modules cleanly', () => {
  const app = router({
    audio: router({
      cycleOutput: protectedProcedure
        .meta({ label: 'Cambia uscita', description: 'Cycle audio output' })
        .mutation(() => null),
    }),
    notes: router({
      add: protectedProcedure.meta({ label: 'Nota', description: 'Add note' }).mutation(() => null),
    }),
  });
  const hidden = new Set(['audio']);
  assert.deepEqual(
    listActions(app, hidden).map((a) => a.path),
    ['notes.add'],
  );
  assert.deepEqual(
    assistantActions(app, hidden).map((a) => a.path),
    ['notes.add'],
  );
});

void test('B11: peer offline hides audio/media/system from registry.list, MCP tools/list, and assistantActions while keeping notes and wake', async (t) => {
  const capturedToolsByTurn: string[][] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    const parsed = z
      .object({ tools: z.array(z.object({ function: z.object({ name: z.string() }) })).default([]) })
      .parse(JSON.parse(bodyText));
    capturedToolsByTurn.push(parsed.tools.map((tool) => tool.function.name));
    return Response.json({ prompt_eval_count: 100, message: { content: 'Nessuna azione.' } });
  };

  const fx = await startNodePairFixture(t, {
    secondaryFetch: fakeFetch,
    secondaryProbeLocalLlm: async () => true,
    primaryAssistant: { ...emptyConfig.assistant, enabled: true, model: 'test-model', numCtx: 8192 },
    primaryWakeTargets: { pc: { mac: '00:00:5e:00:53:01', broadcast: '192.0.2.255' } },
  });

  async function snapshotVisibleTools(expectAssistantOnline: boolean) {
    const regRes = await fx.primaryCall('GET', 'registry.list');
    assert.equal(regRes.ok, true);
    const registryPaths = actionListSchema.parse(regRes.data).map((a) => a.path);

    const mcpPaths = await listMcpToolNames(fx.primary);

    const askRes = await fx.primaryCall('POST', 'assistant.ask', { text: 'audio media pc notes wake' });
    if (expectAssistantOnline) {
      assert.equal(askRes.ok, true);
    } else {
      assert.equal(askRes.ok, false);
      if (!askRes.ok) {
        assert.equal(askRes.code, 'PRECONDITION_FAILED');
        assert.equal(askRes.message, 'Peer node offline');
      }
    }
    const assistantToolNames = expectAssistantOnline ? (capturedToolsByTurn.at(-1) ?? []) : [];

    return { registryPaths, mcpPaths, assistantToolNames };
  }

  // Online: audio.*, media.*, system.* present alongside notes.* and wake.*.
  const online = await snapshotVisibleTools(true);
  for (const prefix of ['audio.', 'media.', 'system.', 'notes.', 'wake.']) {
    assert.ok(
      online.registryPaths.some((p) => p.startsWith(prefix)),
      `expected online registry.list to include ${prefix}`,
    );
  }
  for (const prefix of ['audio_', 'media_', 'system_', 'notes_', 'wake_']) {
    assert.ok(
      online.mcpPaths.some((p) => p.startsWith(prefix)),
      `expected online MCP tools/list to include ${prefix}`,
    );
    assert.ok(
      online.assistantToolNames.some((n) => n.startsWith(prefix)),
      `expected online assistant tools to include ${prefix}`,
    );
  }

  // Offline: audio.*, media.*, system.* absent everywhere; notes.* and wake.* remain.
  // assistant.ask fails with Peer node offline on primary while peer is offline.
  await fx.stopSecondary();
  await fx.waitForPeerOnline(false);

  const turnsBeforeOffline = capturedToolsByTurn.length;
  const offline = await snapshotVisibleTools(false);
  assert.equal(capturedToolsByTurn.length, turnsBeforeOffline);
  for (const prefix of ['audio.', 'media.', 'system.']) {
    assert.equal(
      offline.registryPaths.some((p) => p.startsWith(prefix)),
      false,
      `expected offline registry.list to hide ${prefix}`,
    );
  }
  for (const prefix of ['audio_', 'media_', 'system_']) {
    assert.equal(
      offline.mcpPaths.some((p) => p.startsWith(prefix)),
      false,
      `expected offline MCP tools/list to hide ${prefix}`,
    );
  }
  for (const prefix of ['notes.', 'wake.']) {
    assert.ok(
      offline.registryPaths.some((p) => p.startsWith(prefix)),
      `expected offline registry to keep ${prefix}`,
    );
  }
  for (const prefix of ['notes_', 'wake_']) {
    assert.ok(
      offline.mcpPaths.some((p) => p.startsWith(prefix)),
      `expected offline MCP to keep ${prefix}`,
    );
  }

  // Back online: remote paths return.
  await fx.startSecondary();
  await fx.waitForPeerOnline(true);

  const reconnected = await snapshotVisibleTools(true);
  assert.ok(reconnected.registryPaths.some((p) => p.startsWith('audio.')));
  assert.ok(reconnected.mcpPaths.some((p) => p.startsWith('media_')));
  assert.ok(reconnected.assistantToolNames.some((n) => n.startsWith('system_')));
});
