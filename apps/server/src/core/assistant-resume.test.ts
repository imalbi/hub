import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { openDb } from '../db/index.ts';
import { assistantCheckpoints, assistantCheckpointWrites, pendingProposals } from '../db/schema.ts';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { createAssistantStateStore } from './assistant-state-store.ts';
import { configSchema } from './config.ts';
import { createConfirmations } from './confirmations.ts';

const eventsSchema = z.object({
  result: z.object({ data: z.array(z.object({ title: z.string(), start: z.string().nullable() }).passthrough()) }),
});
const calendarRange =
  '/trpc/calendar.range?input=' + encodeURIComponent(JSON.stringify({ from: '2026-12-14', to: '2026-12-14' }));

function countTables(dbPath: string) {
  const db = openDb(dbPath);
  try {
    return {
      proposals: db.select().from(pendingProposals).all().length,
      checkpoints: db.select().from(assistantCheckpoints).all().length,
      writes: db.select().from(assistantCheckpointWrites).all().length,
    };
  } finally {
    db.$client.close();
  }
}

function makeServer(
  dbPath: string,
  fetchFn: NonNullable<NonNullable<Parameters<typeof buildServer>[0]>['deps']>['fetch'],
  extraConfig: Record<string, unknown> = {},
  settings?: NonNullable<Parameters<typeof buildServer>[0]>['settings'],
) {
  let confirmations: ReturnType<typeof createConfirmations> | undefined;
  let pending: Array<{ id: string; action: string; proposal: boolean; input: unknown; expiresAt: number }> = [];
  const app = buildServer({
    dbPath,
    config: configSchema.parse({ assistant: { enabled: true }, ...extraConfig }),
    ...(settings ? { settings } : {}),
    deps: {
      run: createFakeDesktop(),
      onConfirmations: (value) => {
        confirmations = value;
      },
      fetch: fetchFn,
    },
  });
  assert.ok(confirmations);
  const unsubscribe = confirmations.subscribe((items) => {
    pending = items;
  });
  return {
    app,
    confirmations,
    pending: () => pending,
    close: async () => {
      unsubscribe();
      await app.close();
    },
  };
}

void test('O1: proposals wait 24 hours while danger confirmations keep 2 minutes', { timeout: 15_000 }, (t) => {
  let now = 1_000;
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const store = createAssistantStateStore(db);
  const confirmations = createConfirmations(() => now, undefined, { store });
  t.after(confirmations.subscribe(() => {}));

  const proposalId = confirmations.request({
    agentId: 0,
    name: 'assistente',
    action: 'calendar.add',
    input: { title: 'Visita', day: '2026-12-14' },
    proposal: true,
    run: async () => 'ok',
  });
  const dangerId = confirmations.request({
    agentId: 1,
    name: 'Agent',
    action: 'system.powerOff',
    input: {},
    run: async () => 'ok',
  });
  assert.ok(proposalId && dangerId);

  now = 1_000 + 120_000;
  assert.equal(confirmations.status(dangerId, 1).state, 'expired');
  assert.equal(confirmations.status(proposalId, 0).state, 'pending');

  now = 1_000 + 24 * 60 * 60_000 - 1;
  assert.equal(confirmations.status(proposalId, 0).state, 'pending');
  assert.equal(db.select().from(pendingProposals).all().length, 1);

  now = 1_000 + 24 * 60 * 60_000;
  assert.equal(confirmations.status(proposalId, 0).state, 'expired');
  assert.equal(db.select().from(pendingProposals).all().length, 0);
});

void test(
  'C1: proposal survives server restart, edited save writes once, double tap is refused, and no extra model call runs',
  { timeout: 15_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-slice-c1-'));
    const dbPath = join(dir, 'hub.db');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    let modelCalls = 0;
    const plan = { title: 'Colloquio Aurora', day: '2026-12-14', start: '10:00' };
    const first = makeServer(dbPath, async () => {
      modelCalls += 1;
      return Response.json({
        usage: { prompt_tokens: 100 },
        choices: [{ message: { content: '', tool_calls: [{ function: { name: 'calendar_add', arguments: plan } }] } }],
      });
    });

    const askRes = await first.app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'Aggiungi il colloquio Aurora lunedì alle 10' },
    });
    assert.equal(askRes.statusCode, 200);
    assert.equal(modelCalls, 1);
    assert.equal(first.pending().length, 1);
    const savedProposalId = first.pending()[0]?.id ?? '';
    assert.ok(savedProposalId);
    assert.equal(countTables(dbPath).proposals, 1);
    assert.ok(countTables(dbPath).checkpoints > 0);

    await first.close();

    const second = makeServer(dbPath, async () => {
      modelCalls += 1;
      throw new Error('Model must not be called on restart or save');
    });
    t.after(() => second.close());
    await second.app.ready();

    assert.equal(second.pending().length, 1);
    assert.equal(second.pending()[0]?.id, savedProposalId);
    assert.equal(second.pending()[0]?.proposal, true);

    const edited = { title: 'Colloquio Aurora', day: '2026-12-14', start: '11:30' };
    const results = await Promise.allSettled([
      second.confirmations.confirm(savedProposalId, { kind: 'loopback' }, edited),
      second.confirmations.confirm(savedProposalId, { kind: 'loopback' }, edited),
    ]);
    assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
    assert.equal(results.filter((item) => item.status === 'rejected').length, 1);
    assert.equal(modelCalls, 1);

    const events = eventsSchema.parse((await second.app.inject(calendarRange)).json()).result.data;
    assert.deepEqual(
      events.map((event) => [event.title, event.start]),
      [['Colloquio Aurora', '11:30']],
    );
    assert.deepEqual(countTables(dbPath), { proposals: 0, checkpoints: 0, writes: 0 });
  },
);

void test(
  'C2: denied, expired, and non-waiting turns leave no state in checkpoint tables',
  { timeout: 15_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-slice-c2-'));
    const dbPath = join(dir, 'hub.db');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const replies: Array<{ text: string; calls?: Array<{ name: string; args: Record<string, unknown> }> }> = [
      { text: 'Nessun problema.' },
      { text: '', calls: [{ name: 'calendar_add', args: { title: 'Spesa', day: '2026-12-14' } }] },
      { text: '', calls: [{ name: 'calendar_add', args: { title: 'Corsa', day: '2026-12-14' } }] },
    ];
    const server = makeServer(dbPath, async () => {
      const next = replies.shift() ?? { text: 'Ok.' };
      return Response.json({
        usage: { prompt_tokens: 100 },
        choices: [
          {
            message: {
              content: next.text,
              ...(next.calls
                ? { tool_calls: next.calls.map(({ name, args }) => ({ function: { name, arguments: args } })) }
                : {}),
            },
          },
        ],
      });
    });
    t.after(() => server.close());

    // Plain answer: zero checkpoints remain immediately.
    await server.app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'Ciao' } });
    assert.deepEqual(countTables(dbPath), { proposals: 0, checkpoints: 0, writes: 0 });

    // Denied proposal: zero rows remain.
    await server.app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'Segna spesa lunedì' } });
    assert.equal(server.pending().length, 1);
    assert.equal(countTables(dbPath).proposals, 1);
    server.confirmations.deny(server.pending()[0]?.id ?? '');
    assert.deepEqual(countTables(dbPath), { proposals: 0, checkpoints: 0, writes: 0 });

    // Expired proposal: force expiry in DB and confirm cleanup.
    await server.app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text: 'Segna corsa lunedì' } });
    const expiringId = server.pending()[0]?.id ?? '';
    assert.ok(expiringId);
    const db = openDb(dbPath);
    try {
      db.update(pendingProposals)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .run();
    } finally {
      db.$client.close();
    }
    assert.equal(server.confirmations.status(expiringId, 0).state, 'expired');
    assert.deepEqual(countTables(dbPath), { proposals: 0, checkpoints: 0, writes: 0 });
  },
);

void test(
  'C3: a module closed while a proposal waits leaks none of its card data to the model',
  { timeout: 15_000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-12T10:00:00+01:00') });
    const dir = mkdtempSync(join(tmpdir(), 'hub-slice-c3-'));
    const dbPath = join(dir, 'hub.db');
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ assistant: { enabled: true } }));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const seenBodies: string[] = [];
    const server = makeServer(
      dbPath,
      async (_url, init) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        seenBodies.push(body);
        if (seenBodies.length === 1) {
          return Response.json({
            usage: { prompt_tokens: 100 },
            choices: [
              {
                message: {
                  content: '',
                  tool_calls: [
                    {
                      function: {
                        name: 'calendar_add',
                        arguments: { title: 'SegretoZirconio', day: '2026-12-14', start: '09:00' },
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [{ message: { content: 'Va bene.' } }],
        });
      },
      {},
      { configPath, onRestart: () => {} },
    );
    t.after(() => server.close());

    await server.app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'Aggiungi quel promemoria', conversationId: 'c3-talk' },
    });
    assert.equal(server.pending().length, 1);

    // Clock stays frozen at the same ms so `recentContextTurns` keeps the turn: only the closed-module proposal filter blocks it.
    const saved = await server.app.inject({
      method: 'POST',
      url: '/trpc/settings.savePrivacy',
      payload: { closedToAgents: [], closedToAssistant: ['calendar'], fields: [] },
    });
    assert.equal(saved.statusCode, 200);

    await server.app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'Ciao di nuovo', conversationId: 'c3-talk' },
    });
    assert.equal(seenBodies.length, 2);
    assert.doesNotMatch(seenBodies[1] ?? '', /SegretoZirconio/);
    assert.doesNotMatch(seenBodies[1] ?? '', /calendar_add/);
  },
);

void test(
  'a waiting danger action leaves no saved state: it has no proposal to close it',
  { timeout: 15_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-slice-c-danger-'));
    const dbPath = join(dir, 'hub.db');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const server = makeServer(dbPath, async () =>
      Response.json({
        usage: { prompt_tokens: 100 },
        choices: [{ message: { content: '', tool_calls: [{ function: { name: 'system_powerOff', arguments: {} } }] } }],
      }),
    );
    const res = await server.app.inject({
      method: 'POST',
      url: '/trpc/assistant.ask',
      payload: { text: 'spegni il pc' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(server.pending()[0]?.action, 'system.powerOff');
    await server.close();
    assert.deepEqual(countTables(dbPath), { proposals: 0, checkpoints: 0, writes: 0 });
  },
);

void test('a start after a crash drops half-saved proposals and state nothing waits on', { timeout: 15_000 }, (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const store = createAssistantStateStore(db);
  const checkpoint = { checkpointNs: '', parentCheckpointId: null, type: 'json', checkpoint: '', metadataType: 'json' };
  store.putCheckpoint({ ...checkpoint, threadId: 'turn:1', checkpointId: 'a', metadata: '', createdAt: 1 });
  store.putCheckpoint({ ...checkpoint, threadId: 'turn:2', checkpointId: 'b', metadata: '', createdAt: 1 });
  store.saveProposal({
    id: 'half-saved',
    threadId: 'turn:2',
    agentId: 0,
    name: 'assistente',
    action: 'calendar.add',
    label: 'Aggiungi evento',
    inputJson: '{}',
    deviceForbidden: false,
    turnId: 2,
    writer: null,
    expiresAt: 10_000,
    status: 'running',
    createdAt: 1,
  });
  const confirmations = createConfirmations(() => 2, undefined, { store, hydrate: () => null });

  confirmations.loadPersisted();

  assert.equal(db.select().from(pendingProposals).all().length, 0);
  assert.equal(db.select().from(assistantCheckpoints).all().length, 0);
});
