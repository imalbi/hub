import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { buildServer } from '../server.ts';
import { defineModule } from './module.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { configSchema } from './config.ts';
import { protectedProcedure, router } from './trpc.ts';

type Call = { function: { name: string; arguments: Record<string, unknown> } };
type Reply = { content?: string; calls?: Call[] };

const call = (name: string, args: Record<string, unknown> = {}): Call => ({ function: { name, arguments: args } });
const answerSchema = z.object({
  result: z.object({
    data: z.object({ text: z.string(), steps: z.array(z.object({ path: z.string(), status: z.string() })) }),
  }),
});

const probe = defineModule({
  name: 'probe',
  create: () => ({
    router: router({
      broken: protectedProcedure
        .meta({ label: 'Rotta', description: 'Always fails', assistantRead: true })
        .query((): string[] => {
          throw new Error('broken');
        }),
    }),
  }),
});

async function ask(t: TestContext, text: string, replies: Reply[]) {
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      testModules: [probe],
      onConfirmations: (confirmations) => void confirmations.subscribe(() => {}),
      fetch: async () => {
        const reply = replies.shift() ?? {};
        return Response.json({
          usage: { prompt_tokens: 100 },
          choices: [{ message: { content: reply.content ?? '', tool_calls: reply.calls ?? [] } }],
        });
      },
    },
  });
  t.after(() => app.close());
  const response = await app.inject({ method: 'POST', url: '/trpc/assistant.ask', payload: { text } });
  assert.equal(response.statusCode, 200);
  return answerSchema.parse(response.json()).result.data;
}

const dentist = call('calendar_add', { title: 'Dentista', day: '2027-03-15', start: '10:00' });
const swim = call('calendar_add', { title: 'Nuoto', day: '2027-03-16', start: '18:00' });

void test('two proposals decided after a read are both made', { timeout: 15_000 }, async (t) => {
  const { steps } = await ask(t, 'guarda le note e metti in calendario dentista e nuoto', [
    { calls: [call('notes_open')] },
    { calls: [dentist, swim] },
  ]);
  assert.deepEqual(
    steps.filter((step) => step.path === 'calendar.add').map((step) => step.status),
    ['awaiting confirmation', 'awaiting confirmation'],
  );
});

void test('a call made after being asked again is run', { timeout: 15_000 }, async (t) => {
  const { steps } = await ask(t, 'metti in calendario il dentista lunedì alle 10', [
    { content: 'Fatto, ho aggiunto il dentista.' },
    { calls: [dentist] },
  ]);
  assert.deepEqual(steps, [{ path: 'calendar.add', status: 'awaiting confirmation' }]);
});

void test('a read that fails beside one that worked still gets an answer', { timeout: 15_000 }, async (t) => {
  const { text, steps } = await ask(t, 'note e sonda di prova', [
    { calls: [call('notes_open'), call('probe_broken')] },
    { content: 'Hai le note aperte, la sonda non risponde.' },
  ]);
  assert.deepEqual(
    steps.map((step) => step.status),
    ['done', 'failed'],
  );
  assert.equal(text, 'Hai le note aperte, la sonda non risponde.');
});
