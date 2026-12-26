import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Context } from './trpc.ts';
import { z } from 'zod';
import { openDb } from '../db/index.ts';
import { buildServer } from '../server.ts';
import { createFiles } from './files.ts';
import { createJobRunner } from './jobs.ts';
import { streamSpawn } from './exec.ts';
import { createDeviceSockets } from './auth.ts';
import { emptyConfig } from './config.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import type { AnyRouter } from '@trpc/server';
import { ownerProcedure, router } from './trpc.ts';
import {
  INBOX_SUMMARY_MAX,
  INBOX_TITLE_MAX,
  createInbox,
  createInboxRouter,
  scopeInboxWriter,
  type Inbox,
} from './inbox.ts';
import { createBrief, createBriefRouter } from '../modules/calendar/brief.ts';
import { configSchema } from './config.ts';

process.env.NODE_ENV = 'test';

const rawEnvelopeSchema = z.object({ result: z.object({ data: z.unknown() }) });

function trpcData<T extends z.ZodTypeAny>(res: { statusCode: number; json: () => unknown }, schema: T): z.infer<T> {
  assert.equal(res.statusCode, 200, `Expected 200, got ${res.statusCode}: ${JSON.stringify(res.json())}`);
  return schema.parse(rawEnvelopeSchema.parse(res.json()).result.data);
}

void test('B2: write truncates title and summary, ignores duplicate dedupeKey, validates link', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  let clock = Date.UTC(2026, 11, 10, 8, 0, 0);
  const inbox = createInbox({ db, now: () => clock });

  const longTitle = 'T'.repeat(INBOX_TITLE_MAX + 30);
  const longSummary = 'S'.repeat(INBOX_SUMMARY_MAX + 50);
  const first = inbox.write({
    writer: 'brief',
    title: longTitle,
    summary: longSummary,
    link: '/desk',
    dedupeKey: '2026-12-10',
  });
  assert.ok(first);
  assert.equal(first.title.length, INBOX_TITLE_MAX);
  assert.ok(first.title.endsWith('…'));
  assert.equal(first.summary.length, INBOX_SUMMARY_MAX);
  assert.ok(first.summary.endsWith('…'));
  assert.equal(first.link, '/desk');
  assert.equal(first.readAt, null);

  // Duplicate dedupeKey for the same writer is ignored idempotently.
  const duplicate = inbox.write({
    writer: 'brief',
    title: 'Second brief',
    summary: 'Should not insert',
    dedupeKey: '2026-12-10',
  });
  assert.equal(duplicate, null);
  assert.equal(inbox.list().length, 1);

  // Same dedupeKey for a different writer succeeds.
  clock += 1000;
  const otherWriter = inbox.write({
    writer: 'jobs',
    title: 'Offerta',
    summary: 'Dettagli',
    link: '/desk/jobs',
    dedupeKey: '2026-12-10',
  });
  assert.ok(otherWriter);
  assert.equal(inbox.list().length, 2);

  // Multiple rows without dedupeKey are allowed for the same writer.
  inbox.write({ writer: 'jobs', title: 'Nota 1', summary: 'Uno' });
  inbox.write({ writer: 'jobs', title: 'Nota 2', summary: 'Due' });
  assert.equal(inbox.list().length, 4);

  // External or malformed links are rejected.
  for (const badLink of ['https://example.com', '//evil.com', 'javascript:alert(1)', 'desk/jobs']) {
    assert.throws(() =>
      inbox.write({
        writer: 'jobs',
        title: 'Bad link',
        summary: 'Should throw',
        link: badLink,
      }),
    );
  }
});

void test('B2: retention trims rows older than 30 days and keeps only newest 500', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const base = Date.UTC(2026, 11, 10, 12, 0, 0);
  let clock = base;
  const inbox = createInbox({ db, now: () => clock });

  // Write an old item first, then advance 31 days and write a fresh item.
  inbox.write({ writer: 'brief', title: 'Old brief', summary: 'Old' });
  clock = base + 31 * 86_400_000;
  inbox.write({ writer: 'brief', title: 'Recent brief', summary: 'Recent' });
  const afterAgePrune = inbox.list();
  assert.equal(afterAgePrune.length, 1);
  assert.equal(afterAgePrune[0]?.title, 'Recent brief');

  // Insert 505 more recent rows (total 506 attempts): only newest 500 remain.
  for (let i = 0; i < 505; i += 1) {
    clock += 1000;
    inbox.write({ writer: 'jobs', title: `Item ${i}`, summary: `Summary ${i}` });
  }
  const all = inbox.list(500);
  assert.equal(all.length, 500);
  assert.equal(all[0]?.title, 'Item 504');
  assert.equal(all.at(-1)?.title, 'Item 5');
});

void test('B2: markRead updates readAt and notifies onState subscribers', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  let clock = Date.UTC(2026, 11, 10, 9, 0, 0);
  const inbox = createInbox({ db, now: () => clock });
  const item = inbox.write({ writer: 'brief', title: 'Mattina', summary: 'Riepilogo' });
  assert.ok(item);

  const ac = new AbortController();
  t.after(() => ac.abort());
  const sub = inbox.subscribe(ac.signal);
  const initial = await sub.next();
  assert.equal(initial.done, false);
  assert.equal(initial.value.unreadCount, 1);
  assert.equal(initial.value.items.length, 1);

  clock += 5000;
  const updated = inbox.markRead(item.id);
  assert.ok(updated?.readAt);
  const next = await sub.next();
  assert.equal(next.done, false);
  assert.equal(next.value.unreadCount, 0);
  assert.ok(next.value.items[0]?.readAt);
});

void test('B2: inbox procedures allow loopback and owner-desk, refuse deck devices and agents', async (t) => {
  let inboxRef: Inbox | undefined;
  const app = buildServer({
    dbPath: ':memory:',
    deps: {
      run: createFakeDesktop(),
      onInbox: (instance) => {
        inboxRef = instance;
      },
    },
  });
  t.after(() => app.close());
  await app.ready();

  const seeded = inboxRef?.write({ writer: 'brief', title: 'Test brief', summary: 'Contenuto' });
  assert.ok(seeded);

  // Mint deck device token, owner-desk device token, and agent token.
  const deckCode = trpcData(
    await app.inject({ method: 'POST', url: '/trpc/pairing.createCode', payload: {} }),
    z.object({ code: z.string() }),
  ).code;
  const deckToken = trpcData(
    await app.inject({
      method: 'POST',
      url: '/trpc/pairing.redeem',
      remoteAddress: '192.0.2.21',
      payload: { code: deckCode, deviceName: 'Deck phone' },
    }),
    z.object({ token: z.string() }),
  ).token;

  const ownerCode = trpcData(
    await app.inject({ method: 'POST', url: '/trpc/pairing.createCode', payload: { scope: 'owner-desk' } }),
    z.object({ code: z.string() }),
  ).code;
  const ownerToken = trpcData(
    await app.inject({
      method: 'POST',
      url: '/trpc/pairing.redeem',
      remoteAddress: '192.0.2.22',
      payload: { code: ownerCode, deviceName: 'Owner phone' },
    }),
    z.object({ token: z.string() }),
  ).token;

  const agentToken = trpcData(
    await app.inject({ method: 'POST', url: '/trpc/agents.create', payload: { name: 'External agent' } }),
    z.object({ token: z.string() }),
  ).token;

  // Deck device is FORBIDDEN (403); agent token on non-loopback /trpc is UNAUTHORIZED (401).
  const deckListRes = await app.inject({
    method: 'GET',
    url: '/trpc/inbox.list',
    remoteAddress: '192.0.2.21',
    headers: { authorization: `Bearer ${deckToken}` },
  });
  assert.equal(deckListRes.statusCode, 403);
  assert.equal(deckListRes.json().error.data.code, 'FORBIDDEN');

  const deckMarkRes = await app.inject({
    method: 'POST',
    url: '/trpc/inbox.markRead',
    remoteAddress: '192.0.2.21',
    headers: { authorization: `Bearer ${deckToken}`, 'content-type': 'application/json' },
    payload: { id: seeded.id },
  });
  assert.equal(deckMarkRes.statusCode, 403);
  assert.equal(deckMarkRes.json().error.data.code, 'FORBIDDEN');

  const agentHttpList = await app.inject({
    method: 'GET',
    url: '/trpc/inbox.list',
    remoteAddress: '192.0.2.23',
    headers: { authorization: `Bearer ${agentToken}` },
  });
  assert.equal(agentHttpList.statusCode, 401);
  assert.equal(agentHttpList.json().error.data.code, 'UNAUTHORIZED');

  const agentHttpMark = await app.inject({
    method: 'POST',
    url: '/trpc/inbox.markRead',
    remoteAddress: '192.0.2.23',
    headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' },
    payload: { id: seeded.id },
  });
  assert.equal(agentHttpMark.statusCode, 401);
  assert.equal(agentHttpMark.json().error.data.code, 'UNAUTHORIZED');

  // Loopback succeeds on inbox.list and owner-desk succeeds on inbox.list + inbox.markRead.
  const loopbackList = trpcData(
    await app.inject({ method: 'GET', url: '/trpc/inbox.list' }),
    z.array(z.object({ id: z.number(), readAt: z.string().nullable() })),
  );
  assert.equal(loopbackList.length, 1);
  assert.equal(loopbackList[0]?.readAt, null);

  const ownerList = trpcData(
    await app.inject({
      method: 'GET',
      url: '/trpc/inbox.list',
      remoteAddress: '192.0.2.22',
      headers: { authorization: `Bearer ${ownerToken}` },
    }),
    z.array(z.object({ id: z.number(), readAt: z.string().nullable() })),
  );
  assert.equal(ownerList.length, 1);

  const marked = trpcData(
    await app.inject({
      method: 'POST',
      url: '/trpc/inbox.markRead',
      remoteAddress: '192.0.2.22',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      payload: { id: seeded.id },
    }),
    z.object({ id: z.number(), readAt: z.string().nullable() }),
  );
  assert.ok(marked.readAt);

  // Deck device is FORBIDDEN (403) on inbox.read too.
  const deckReadRes = await app.inject({
    method: 'GET',
    url: '/trpc/inbox.read',
    remoteAddress: '192.0.2.21',
    headers: { authorization: `Bearer ${deckToken}` },
  });
  assert.equal(deckReadRes.statusCode, 403);
  assert.equal(deckReadRes.json().error.data.code, 'FORBIDDEN');

  // Only inbox.read is exposed in registry.list and MCP tools.
  const registry = trpcData(
    await app.inject({ method: 'GET', url: '/trpc/registry.list' }),
    z.array(z.object({ path: z.string() })),
  );
  assert.deepEqual(
    registry.filter((action) => action.path.startsWith('inbox.')).map((action) => action.path),
    ['inbox.read'],
  );
  const mcpTools = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  });
  assert.equal(mcpTools.statusCode, 200);
  const mcpToolNames = z
    .object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) })
    .parse(mcpTools.json())
    .result.tools.map((tool) => tool.name);
  assert.deepEqual(
    mcpToolNames.filter((name) => name.includes('inbox')),
    ['inbox_read'],
  );
});

void test('B2: direct agent caller and agentRequest context are forbidden on inbox procedures', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  const inbox = createInbox({ db });
  const item = inbox.write({ writer: 'brief', title: 'Test', summary: 'Body' });
  assert.ok(item);
  const routes = createInboxRouter(inbox);
  const baseCtx = {
    db,
    files,
    jobs,
    config: emptyConfig,
    run: createFakeDesktop(),
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  };
  const agentCaller = routes.createCaller({
    ...baseCtx,
    client: { kind: 'agent', agentId: 1, name: 'Test' },
  });
  const approvedAgentCaller = routes.createCaller({
    ...baseCtx,
    client: { kind: 'loopback' },
    agentRequest: true,
  });

  for (const caller of [agentCaller, approvedAgentCaller]) {
    await assert.rejects(caller.list(), { code: 'FORBIDDEN' });
    await assert.rejects(caller.markRead({ id: item.id }), { code: 'FORBIDDEN' });
  }
  assert.equal((await agentCaller.read()).length, 1);
});

void test('249 B1/B2: inbox.read returns stripped items newest first, filters by writer, caps limit, and keeps unread counts unchanged', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  let clock = Date.UTC(2026, 11, 21, 9, 0, 0);
  const inbox = createInbox({ db, now: () => clock });
  inbox.write({
    writer: 'calendar',
    title: 'Brief mattina',
    summary: 'Tre eventi oggi',
    link: '/desk/calendar',
    source: 'Agenda',
    replies: [{ label: 'Apri', link: '/desk/calendar', primary: true }],
  });
  clock += 1000;
  inbox.write({
    writer: 'lavoro',
    title: 'Nuova offerta',
    summary: 'Acme cerca frontend',
    link: '/desk/ricerca',
    source: 'LinkedIn',
    replies: [{ label: 'Già risposto', action: 'lavoro.markAnswered', input: { id: 1 } }],
    outcome: 'Aperta',
    undo: { action: 'lavoro.reopen', input: { id: 1 } },
  });
  clock += 1000;
  inbox.write({
    writer: 'lavoro',
    title: 'Colloquio',
    summary: 'Confermato alle 15:00',
    readAt: new Date(clock),
  });

  const routes = createInboxRouter(inbox);
  const baseCtx = {
    db,
    files,
    jobs,
    config: emptyConfig,
    run: createFakeDesktop(),
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
  };
  const agentCaller = routes.createCaller({
    ...baseCtx,
    client: { kind: 'agent', agentId: 1, name: 'Test' },
  });
  const deckCaller = routes.createCaller({
    ...baseCtx,
    client: { kind: 'device', deviceId: 1, expiresAt: Date.now() + 86_400_000, scope: 'deck' },
  });

  const unreadBefore = inbox.state().unreadCount;
  assert.equal(unreadBefore, 2);

  const all = await agentCaller.read();
  assert.equal(all.length, 3);
  assert.deepEqual(
    all.map((row) => row.title),
    ['Colloquio', 'Nuova offerta', 'Brief mattina'],
  );
  for (const row of all) {
    assert.deepEqual(Object.keys(row).toSorted(), ['createdAt', 'readAt', 'summary', 'title', 'writer']);
  }
  assert.equal(all[0]?.readAt, new Date(clock).toISOString());
  assert.equal(all[1]?.readAt, null);

  const lavoroOnly = await agentCaller.read({ writer: 'lavoro', limit: 1 });
  assert.equal(lavoroOnly.length, 1);
  assert.equal(lavoroOnly[0]?.writer, 'lavoro');
  assert.equal(lavoroOnly[0]?.title, 'Colloquio');

  assert.equal(inbox.state().unreadCount, unreadBefore);
  assert.deepEqual(inbox.state().unreadByWriter, { calendar: 1, lavoro: 1 });

  await assert.rejects(agentCaller.read({ limit: 51 }));
  await assert.rejects(deckCaller.read(), { code: 'FORBIDDEN' });

  for (let i = 0; i < 55; i += 1) {
    clock += 1000;
    inbox.write({ writer: 'jobs', title: `Row ${i}`, summary: `S ${i}` });
  }
  assert.equal((await agentCaller.read()).length, 20);
  assert.equal((await agentCaller.read({ limit: 50 })).length, 50);
  assert.equal(inbox.read({ limit: 99 }).length, 50);
});

void test('scopeInboxWriter fixes writer to the module name even when untyped payload passes writer', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const inbox = createInbox({ db });
  const scoped = scopeInboxWriter(inbox.writer, 'lavoro');

  const spoofedPayload = Object.assign(
    { title: 'Nuove offerte', summary: 'Azienda: Ruolo', link: '/desk/ricerca', dedupeKey: 'batch-1' },
    { writer: 'brief' },
  );
  const written = scoped.write(spoofedPayload);
  assert.ok(written);
  assert.equal(written.writer, 'lavoro');

  const duplicate = scoped.write({
    title: 'Altra nota',
    summary: 'Duplicata',
    dedupeKey: 'batch-1',
  });
  assert.equal(duplicate, null);
  assert.equal(inbox.list().length, 1);
});

void test('replies validation enforces max 3, writer prefix on actions, and safe reply links', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  let clock = Date.UTC(2026, 11, 15, 8, 4, 0);
  const inbox = createInbox({ db, now: () => clock });
  const scoped = scopeInboxWriter(inbox.writer, 'lavoro');

  const valid = scoped.write({
    title: 'Proposta',
    summary: 'Messaggio LinkedIn',
    source: 'Mail di LinkedIn · 7:42',
    dedupeKey: 'ask:1',
    replies: [
      { label: 'Apri LinkedIn', link: 'https://www.linkedin.com/messaging/', primary: true },
      { label: 'Già risposto', action: 'lavoro.markAnswered', input: { id: 1 }, outcome: 'Segnata risposta' },
      { label: 'Non mi interessa', action: 'lavoro.dismiss', input: { id: 1 } },
    ],
  });
  assert.ok(valid);
  assert.equal(valid.source, 'Mail di LinkedIn · 7:42');
  assert.equal(valid.replies?.length, 3);
  assert.equal(valid.replies?.[0]?.link, 'https://www.linkedin.com/messaging/');

  // More than 3 replies is rejected.
  assert.throws(() =>
    scoped.write({
      title: 'Troppe',
      summary: 'Quattro',
      replies: [
        { label: '1', action: 'lavoro.a' },
        { label: '2', action: 'lavoro.b' },
        { label: '3', action: 'lavoro.c' },
        { label: '4', action: 'lavoro.d' },
      ],
    }),
  );

  // Action outside writer module prefix is rejected.
  assert.throws(() =>
    scoped.write({
      title: 'Altro modulo',
      summary: 'Bad action',
      replies: [{ label: 'Spegni', action: 'system.powerOff' }],
    }),
  );

  // Undo action outside writer module prefix is rejected.
  assert.throws(() =>
    scoped.write({
      title: 'Bad undo',
      summary: 'Cross module undo',
      replies: [{ label: 'Ok', action: 'lavoro.ok', undoAction: 'notes.remove' }],
    }),
  );

  // Unsafe link scheme in reply is rejected.
  assert.throws(() =>
    scoped.write({
      title: 'Bad link',
      summary: 'JS url',
      replies: [{ label: 'Apri', link: 'javascript:alert(1)' }],
    }),
  );

  // markWriterRead marks only matching writer items as read.
  inbox.write({ writer: 'brief', title: 'Morning', summary: 'Summary' });
  clock += 60_000;
  const markedCount = inbox.markWriterRead('lavoro');
  assert.equal(markedCount, 1);
  const items = inbox.list();
  assert.ok(items.find((row) => row.writer === 'lavoro')?.readAt);
  assert.equal(items.find((row) => row.writer === 'brief')?.readAt, null);

  // resolveByDedupeKey + reopenByDedupeKey update outcome and undo cleanly.
  const resolved = scoped.resolveByDedupeKey('ask:1', 'Segnata risposta alle 8:05', {
    action: 'lavoro.reopen',
    input: { id: 1 },
  });
  assert.equal(resolved?.outcome, 'Segnata risposta alle 8:05');
  assert.equal(resolved?.undo?.action, 'lavoro.reopen');
  const reopened = scoped.reopenByDedupeKey('ask:1');
  assert.equal(reopened?.outcome, null);
  assert.equal(reopened?.undo, null);
});

void test('inbox.reply and inbox.undo execute module procedures through router and track outcome', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  let clock = new Date(2026, 11, 15, 8, 4, 0).getTime();
  const inbox = createInbox({ db, now: () => clock });
  inbox.setSpecialists([{ name: 'notes', description: 'Appunti rapidi' }]);

  let finalApp: AnyRouter | undefined;
  const app = router({
    notes: router({
      archive: ownerProcedure
        .meta({ label: 'Archivia nota', description: 'Archive note' })
        .input(z.object({ key: z.string() }))
        .mutation(({ input }) => ({ archived: input.key })),
      restore: ownerProcedure
        .meta({ label: 'Ripristina nota', description: 'Restore note' })
        .input(z.object({ key: z.string() }))
        .mutation(({ input }) => ({ restored: input.key })),
    }),
    inbox: createInboxRouter(inbox, () => finalApp),
  });
  finalApp = app;

  const seeded = inbox.write({
    writer: 'notes',
    title: 'Nota vecchia',
    summary: 'Archivio?',
    replies: [
      {
        label: 'Archivia',
        action: 'notes.archive',
        input: { key: 'n1' },
        primary: true,
        outcome: 'Archiviata',
        undoAction: 'notes.restore',
        undoInput: { key: 'n1' },
      },
    ],
  });
  assert.ok(seeded);

  const caller = app.createCaller({
    db,
    files,
    jobs,
    config: emptyConfig,
    run: createFakeDesktop(),
    remoteAddress: '127.0.0.1',
    sockets: createDeviceSockets(),
    restart: () => false,
    client: { kind: 'loopback' },
  });

  const stateBefore = await caller.inbox.state();
  assert.deepEqual(stateBefore.specialists, [
    { name: 'notes', description: 'Appunti rapidi', label: 'notes', chat: true },
  ]);

  const afterReply = await caller.inbox.reply({ id: seeded.id, replyIndex: 0 });
  assert.equal(afterReply.outcome, 'Archiviata alle 8:04');
  assert.deepEqual(afterReply.undo, { action: 'notes.restore', input: { key: 'n1' } });
  assert.ok(afterReply.readAt);

  const afterUndo = await caller.inbox.undo({ id: seeded.id });
  assert.equal(afterUndo.outcome, null);
  assert.equal(afterUndo.undo, null);
});

void test('A1: the state counts unread per writer and carries each specialist label and chat flag', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const inbox = createInbox({ db });
  inbox.setSpecialists([
    { name: 'lavoro', description: 'Ricerca', label: 'Ricerca lavoro' },
    { name: 'calendar', description: 'Agenda', label: 'Calendario', chat: false },
  ]);
  inbox.write({ writer: 'lavoro', title: 'Uno', summary: 'a' });
  inbox.write({ writer: 'lavoro', title: 'Due', summary: 'b' });
  inbox.write({ writer: 'calendar', title: 'Tre', summary: 'c' });
  const stranger = inbox.write({ writer: 'undeclared', title: 'Quattro', summary: 'd' });
  assert.ok(stranger);

  const state = inbox.state();
  assert.deepEqual(state.unreadByWriter, { lavoro: 2, calendar: 1, undeclared: 1 });
  assert.equal(state.unreadCount, 4);
  assert.deepEqual(state.specialists, [
    { name: 'lavoro', description: 'Ricerca', label: 'Ricerca lavoro', chat: true },
    { name: 'calendar', description: 'Agenda', label: 'Calendario', chat: false },
  ]);

  inbox.markWriterRead('lavoro');
  assert.deepEqual(inbox.state().unreadByWriter, { calendar: 1, undeclared: 1 });

  // Writing with readAt already set keeps the item visible without bumping unread counters.
  const readAt = new Date(Date.UTC(2026, 11, 15, 9, 0, 0));
  const preRead = scopeInboxWriter(inbox.writer, 'lavoro').write({
    title: 'Aggiornamento posta',
    summary: 'Già letto',
    createdAt: readAt,
    readAt,
  });
  assert.ok(preRead);
  assert.equal(preRead.readAt, readAt.toISOString());
  assert.equal(inbox.state().unreadCount, 2);
  assert.deepEqual(inbox.state().unreadByWriter, { calendar: 1, undeclared: 1 });
});

void test('A3: the migration moves rows written by brief to the calendar writer and keeps the rest', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync, readdirSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const folder = fileURLToPath(new URL('../../drizzle/', import.meta.url));
  const name = readdirSync(folder).find((entry) => entry.endsWith('_brief_rows_to_calendar'));
  assert.ok(name);
  const sqlText = readFileSync(`${folder}${name}/migration.sql`, 'utf8');

  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  const inbox = createInbox({ db });
  inbox.write({ writer: 'brief', title: 'Mattina', summary: 'x', dedupeKey: '2026-12-17' });
  inbox.write({ writer: 'calendar', title: 'Visita', summary: 'y', dedupeKey: 'e1:2026-12-17:540' });
  inbox.write({ writer: 'lavoro', title: 'Altro', summary: 'z' });
  const raw: InstanceType<typeof DatabaseSync> = db.$client;
  raw.exec(sqlText);
  raw.exec(sqlText); // a second run changes nothing
  const writers = inbox
    .list()
    .map((item) => item.writer)
    .toSorted();
  assert.deepEqual(writers, ['calendar', 'calendar', 'lavoro']);
});

void test('A5: the migration renames a stored brief.refresh schedule and keeps other schedules', async (t) => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const folder = fileURLToPath(new URL('../../drizzle/', import.meta.url));
  const name = readdirSync(folder).find((entry) => entry.endsWith('_brief_schedule_to_calendar'));
  assert.ok(name);
  const sqlText = readFileSync(`${folder}${name}/migration.sql`, 'utf8');

  const db = openDb(':memory:');
  t.after(() => db.$client.close());
  db.$client.exec(
    "INSERT INTO job_schedules (id, action, kind, time) VALUES ('a', 'brief.refresh', 'daily', '08:00'), ('b', 'notes.sweep', 'daily', '09:00')",
  );
  db.$client.exec(sqlText);
  db.$client.exec(sqlText);
  const rows = db.$client
    .prepare('SELECT id, action FROM job_schedules ORDER BY id')
    .all()
    .map((row) => ({ id: row['id'], action: row['action'] }));
  assert.deepEqual(rows, [
    { id: 'a', action: 'calendar.brief.refresh' },
    { id: 'b', action: 'notes.sweep' },
  ]);
});

void test('inbox.read hides closed modules from an agent, before the limit, and the mixed Brief with them', async (t) => {
  const db = openDb(':memory:');
  const files = createFiles();
  const jobs = createJobRunner(db, streamSpawn, 2);
  t.after(async () => {
    jobs.close();
    await files.close();
    db.$client.close();
  });
  let clock = Date.UTC(2026, 0, 5, 9, 0, 0);
  const inbox = createInbox({ db, now: () => clock });
  const add = (writer: string, title: string) => {
    clock += 1000;
    inbox.write({ writer, title, summary: 'x' });
  };
  add('calendar', 'Promemoria dentista');
  add('calendar', 'Brief del mattino');
  add('garden', 'Annaffiare');
  add('garden', 'Potare');
  const brief = createBrief({ db, config: configSchema.parse({}).assistant, fetcher: fetch, log: { warn() {} } });
  const app = router({ calendar: router({ brief: createBriefRouter(brief) }) });
  const routes = createInboxRouter(inbox, () => app);
  const base = {
    db,
    files,
    jobs,
    config: emptyConfig,
    run: createFakeDesktop(),
    remoteAddress: '',
    sockets: createDeviceSockets(),
    restart: () => false,
    client: { kind: 'agent', agentId: 1, name: 'Test' } as const,
  };
  const chat = { kind: 'agent', agentId: 0, name: 'assistente' } as const;
  const local = { kind: 'agent', agentId: 0, name: 'Locale' } as const;
  const titles = async (over: Partial<Context>, limit?: number) =>
    (await routes.createCaller({ ...base, ...over }).read({ limit })).map((row) => row.title);
  const closed = (module: string) => ({ ...emptyConfig, mcp: { ...emptyConfig.mcp, closedModules: [module] } });
  const chatClosed = (module: string) => ({
    ...emptyConfig,
    privacy: { ...emptyConfig.privacy, closedToAssistant: [module] },
  });

  assert.equal((await titles({})).length, 4);
  // Garden is newest: the limit still returns the newest open rows.
  assert.deepEqual(await titles({ config: closed('garden') }, 2), ['Brief del mattino', 'Promemoria dentista']);
  // The Brief mixes notes in, though calendar wrote it.
  assert.deepEqual(await titles({ config: closed('notes') }), ['Potare', 'Annaffiare', 'Promemoria dentista']);
  assert.equal((await titles({ config: closed('garden'), client: local })).length, 2);
  assert.equal(
    (await titles({ config: closed('garden'), client: { kind: 'loopback' }, agentRequest: true })).length,
    2,
  );
  // Hub's own chat follows its own list, not the agents' one.
  assert.equal((await titles({ config: closed('garden'), client: chat })).length, 4);
  assert.equal((await titles({ config: chatClosed('garden'), client: chat })).length, 2);
  assert.equal((await titles({ config: closed('garden'), client: { kind: 'loopback' } })).length, 4);

  // Lavoro writes cards from the owner's mail: closing Posta hides those, not Lavoro's other ones.
  const lavoro = (title: string, dedupeKey: string) => {
    clock += 1000;
    inbox.write({ writer: 'lavoro', title, summary: 'x', dedupeKey });
  };
  lavoro('Pacchetto colloquio', 'interview-pack:1');
  lavoro('Colloquio da una mail', 'proposal:1');
  lavoro('Domanda da una mail', 'mail-ask:1');
  lavoro('Aggiornamento posta', 'recap:1');
  assert.deepEqual(await titles({ config: closed('mail') }, 2), ['Pacchetto colloquio', 'Potare']);
  assert.equal((await titles({ config: closed('mail') })).length, 5);
  assert.equal((await titles({ config: chatClosed('mail'), client: chat })).length, 5);
  assert.equal((await titles({ config: closed('mail'), client: chat })).length, 8);
  assert.equal((await titles({ config: closed('mail'), client: { kind: 'loopback' } })).length, 8);
});
