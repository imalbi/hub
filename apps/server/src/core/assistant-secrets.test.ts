import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { configSchema } from './config.ts';
import { localDay } from './day.ts';
import { capLines } from './assistant-context.ts';
import { maskSecrets, stringifyMasked } from './assistant-secrets.ts';
import { protectedProcedure, router } from './trpc.ts';
import { buildServer } from '../server.ts';
import { createFakeDesktop } from '../testing/fake-desktop.ts';
import { TEST_NOW } from '../testing/test-clock.ts';

process.env.NODE_ENV = 'test';

const pemKey = [
  ['-----BEGIN RSA PRIVATE', 'KEY-----'].join(' '),
  'MIIEowIBAAKCAQEAnFakeKeyBody1234567890',
  'moreFakeKeyMaterial9876543210==',
  ['-----END RSA PRIVATE', 'KEY-----'].join(' '),
].join('\n');
const truncatedPem = [
  ['-----BEGIN OPENSSH PRIVATE', 'KEY-----'].join(' '),
  'b3BlbnNzaC1rZXktdjEAAAAAFakeBodyOnly',
].join('\n');
const openAiKey = ['sk', 'proj', 'AbCdEfGhIjKlMnOpQrStUvWx1234'].join('-'); // guard-private: allow invented token fixture
const googleKey = ['AIza', 'SyFakeKey0123456789abcdefghijklmnop'].join(''); // guard-private: allow invented token fixture
const ghToken = ['ghp', 'FakeGitHubToken1234567890abcd'].join('_'); // guard-private: allow invented token fixture
const ghFineToken = ['github_pat', '11FakeFineGrained1234567890ab'].join('_'); // guard-private: allow invented token fixture
const slackToken = ['xoxb', '1234567890', 'fakeSlackToken'].join('-'); // guard-private: allow invented token fixture
const tgToken = ['123456789', 'AAFakeTelegramToken0123456789abcdef'].join(':'); // guard-private: allow invented token fixture
const awsKey = ['AKIA', 'FAKEEXAMPLE12345'].join('');
const glToken = ['glpat', 'FakeGitLabToken1234567890'].join('-');
const jwtToken = [
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlRlc3QifQ',
  'FakeSignatureValue1234567890',
].join('.');
const bearerValue = 'BearerFakeTokenValue1234567890';
// Standard Luhn-valid invented test card numbers (never real accounts).
const visaSpaced = ['4532', '0151', '1283', '0366'].join(' ');
const visaDashed = ['4532', '0151', '1283', '0366'].join('-');
const amexCard = ['3782', '822463', '10005'].join(' ');
const visa13 = '4111111111119';
const nonLuhn16 = '4532 0151 1283 0367';
// 13-digit Unix ms timestamp that happens to pass Luhn.
const luhnTimestamp = '1735480000009';

void test('masks private keys, full and truncated, preserving surrounding text', () => {
  const full = `Nota:\n${pemKey}\nFine nota.`;
  const masked = maskSecrets(full);
  assert.equal(masked, 'Nota:\n[nascosto]\nFine nota.');
  assert.doesNotMatch(masked, /FakeKeyBody|BEGIN RSA/);

  const partial = `Ecco: ${truncatedPem}`;
  assert.equal(maskSecrets(partial), 'Ecco: [nascosto]');
});

void test('masks known token shapes while keeping sentences readable', () => {
  const cases: Array<[string, string]> = [
    [`chiave ${openAiKey} ok`, 'chiave [nascosto] ok'],
    [`chiave ${googleKey} ok`, 'chiave [nascosto] ok'],
    [`chiave ${ghToken} ok`, 'chiave [nascosto] ok'],
    [`chiave ${ghFineToken} ok`, 'chiave [nascosto] ok'],
    [`chiave ${slackToken} ok`, 'chiave [nascosto] ok'],
    [`bot ${tgToken} ok`, 'bot [nascosto] ok'],
    [`aws ${awsKey} ok`, 'aws [nascosto] ok'],
    [`gitlab ${glToken} ok`, 'gitlab [nascosto] ok'],
    [`jwt ${jwtToken} ok`, 'jwt [nascosto] ok'],
    [`Authorization: Bearer ${bearerValue}`, 'Authorization: Bearer [nascosto]'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(maskSecrets(input), expected, input);
  }
});

void test('masks credential assignments keeping labels and punctuation', () => {
  assert.equal(maskSecrets('password: ProvaSicura99.'), 'password: [nascosto].');
  assert.equal(maskSecrets('password=ProvaSicura99'), 'password=[nascosto]');
  assert.equal(maskSecrets('api_key: MyFakeKey123'), 'api_key: [nascosto]');
  assert.equal(maskSecrets('token=abc123def'), 'token=[nascosto]');
  assert.equal(maskSecrets('token: abc123def'), 'token: [nascosto]');
  assert.equal(maskSecrets('secret: supersegretolungo'), 'secret: [nascosto]');
  assert.equal(maskSecrets('{"password":"myValue99"}'), '{"password":"[nascosto]"}');
  assert.equal(maskSecrets('{"token":"shortVal"}'), '{"token":"[nascosto]"}');
});

void test('masks only card numbers that pass Luhn and ignores 13-digit Unix timestamps', () => {
  assert.equal(maskSecrets(`Carta ${visaSpaced} scade 12/28.`), 'Carta [nascosto] scade 12/28.');
  assert.equal(maskSecrets(`Carta ${visaDashed} ok`), 'Carta [nascosto] ok');
  assert.equal(maskSecrets(`Amex ${amexCard} ok`), 'Amex [nascosto] ok');
  assert.equal(maskSecrets(`Legacy ${visa13} ok`), 'Legacy [nascosto] ok');
  assert.equal(maskSecrets(`Non valida ${nonLuhn16} ok`), `Non valida ${nonLuhn16} ok`);
  assert.equal(maskSecrets(`Timestamp ${luhnTimestamp}`), `Timestamp ${luhnTimestamp}`);
});

void test('masks one-time codes and PIN next to their keyword', () => {
  assert.equal(maskSecrets('Il tuo codice di verifica è 482910.'), 'Il tuo codice di verifica è [nascosto].');
  assert.equal(maskSecrets('Codice OTP: 739204'), 'Codice OTP: [nascosto]');
  assert.equal(maskSecrets('OTP 123456'), 'OTP [nascosto]');
  assert.equal(maskSecrets('2FA code: 847291'), '2FA code: [nascosto]');
  assert.equal(maskSecrets('Il codice monouso è 558811.'), 'Il codice monouso è [nascosto].');
  assert.equal(maskSecrets('codice di sicurezza: 918273'), 'codice di sicurezza: [nascosto]');
  assert.equal(maskSecrets('PIN: 4829'), 'PIN: [nascosto]');
  assert.equal(maskSecrets('Il tuo PIN è 4829.'), 'Il tuo PIN è [nascosto].');
  assert.equal(maskSecrets('482910 è il tuo codice di verifica'), '[nascosto] è il tuo codice di verifica');
  assert.equal(maskSecrets('verification code is 482910'), 'verification code is [nascosto]');
});

void test('ordinary Italian sentences come out identical', () => {
  const sentences = [
    'Appuntamento dal dentista domani 14 gennaio 2027 alle 15:30.',
    'La fattura n. 20260412 di 149,90 euro scade il 31 dicembre.',
    'Chiamami al +39 333 123 4567 oppure allo 02 1234 5678.', // guard-private: allow invented phone number
    'Ordine #84920145 confermato, totale 59,00 € con consegna il 5 marzo.',
    'Il codice postale di Torino è 10121.',
    "Il codice dell'ordine 482910 è stato spedito ieri mattina.",
    'Il codice di tracciamento è 849201 per il pacco arrivato al deposito.',
    'Il codice sconto è 15 euro sul prossimo acquisto in negozio.',
    'Ho comprato un token della metro pagato 2,00 euro.',
    'Il token: come funziona la durata della sessione nella guida.',
    'Ho comprato un pin da 4 euro al mercatino rionale.',
    'Il pin della mappa segnava il numero 24 in via Roma.',
    'Il codice fiscale e la partita IVA vanno inviati entro il 30 aprile.',
    'Password dimenticata? Segui la guida per reimpostarla.',
  ];
  for (const sentence of sentences) {
    assert.equal(maskSecrets(sentence), sentence, sentence);
  }
});

void test('stringifyMasked keeps JSON valid and masks secret keys and nested strings', () => {
  const raw = stringifyMasked({
    subject: 'Accesso',
    password: 'SecretValue99',
    body: `Dettagli:\n${pemKey}\nOrdine #84920145 di 29,90 €.`,
    nested: [{ token: 'shortTok', note: 'PIN: 4829' }],
    createdAt: 1735480000003,
  });
  assert.ok(raw);
  const parsed: unknown = JSON.parse(raw);
  assert.deepEqual(parsed, {
    subject: 'Accesso',
    password: '[nascosto]',
    body: 'Dettagli:\n[nascosto]\nOrdine #84920145 di 29,90 €.',
    nested: [{ token: '[nascosto]', note: 'PIN: [nascosto]' }],
    createdAt: 1735480000003,
  });
});

void test('capLines masks secrets spanning multiple lines or sitting on the 4000-char edge', () => {
  const padding = 'a'.repeat(3990);
  const capped = capLines([padding, `password: EdgeSecret999`], 4000);
  assert.doesNotMatch(capped, /EdgeSecret/);

  const multi = capLines(['Prima riga', pemKey, 'Ultima riga'], 4000);
  assert.equal(multi, 'Prima riga\n[nascosto]\nUltima riga');
});

void test('A1: the model request never sees a secret from boundedResult or summary while the page still shows it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: TEST_NOW });
  const secretValue = 'EdgeSecretValue99';
  const bodies: string[] = [];
  const app = buildServer({
    dbPath: ':memory:',
    config: configSchema.parse({ assistant: { enabled: true } }),
    deps: {
      run: createFakeDesktop(),
      testRouters: {
        demo: router({
          edgeRead: protectedProcedure
            .meta({
              label: 'Lettura lunga',
              description: 'Read long text fixture',
              pageOnly: true,
              assistantRead: true,
            })
            .input(z.object({}).default({}))
            .query(() => ({
              text: `${'x'.repeat(3982)} password: ${secretValue}`,
              apiKey: ghToken,
            })),
        }),
      },
      fetch: async (_url, init) => {
        const raw = typeof init?.body === 'string' ? init.body : '{}';
        bodies.push(raw);
        if (bodies.length === 1) {
          return Response.json({
            usage: { prompt_tokens: 100 },
            choices: [
              { message: { content: '', tool_calls: [{ function: { name: 'demo_edgeRead', arguments: {} } }] } },
            ],
          });
        }
        return Response.json({
          usage: { prompt_tokens: 150 },
          choices: [{ message: { content: 'Ho letto il dato.' } }],
        });
      },
    },
  });
  t.after(() => app.close());

  const today = localDay(TEST_NOW);
  await app.inject({
    method: 'POST',
    url: '/trpc/notes.add',
    payload: { text: `Segreto in nota: password: ${secretValue}`, forDay: today },
  });

  const ask = await app.inject({
    method: 'POST',
    url: '/trpc/assistant.ask',
    payload: { text: 'Leggi demo edge?' },
  });
  assert.equal(ask.statusCode, 200);
  assert.ok(bodies.length >= 2);
  for (const body of bodies) {
    assert.equal(body.includes(secretValue), false, 'secret leaked in model request');
    assert.equal(body.includes(ghToken), false, 'token leaked in model request');
    assert.equal(body.includes('EdgeSec'), false, 'partial secret leaked at 4000-char edge');
  }
  assert.match(bodies[0] ?? '', /password: \[nascosto\]/);

  // The page query itself still returns the real unmasked note and data.
  const pageNote = await app.inject({ method: 'GET', url: '/trpc/notes.open' });
  assert.match(pageNote.body, new RegExp(secretValue));
  const pageEdge = await app.inject({ method: 'GET', url: '/trpc/demo.edgeRead' });
  assert.match(pageEdge.body, new RegExp(secretValue));
  assert.match(pageEdge.body, new RegExp(ghToken));
});
