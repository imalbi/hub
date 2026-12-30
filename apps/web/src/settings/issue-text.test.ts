import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { compile } from '@inlang/paraglide-js';
import { formatIssue, issueTextForCell, issueTextForField, joinUniqueIssues, type IssueCopy } from './issue-text.ts';

async function loadCopy(): Promise<IssueCopy> {
  const outdir = await mkdtemp(join(tmpdir(), 'hub-issue-copy-'));
  try {
    await compile({
      project: fileURLToPath(new URL('../../project.inlang', import.meta.url)),
      outdir,
      outputStructure: 'message-modules',
      strategy: ['baseLocale'],
    });
    const m: typeof import('../paraglide/messages.js') = await import(pathToFileURL(join(outdir, 'messages.js')).href);
    return {
      required: () => m.settings_issue_required(),
      minNumber: (value) => m.settings_issue_min_number({ value }),
      maxNumber: (value) => m.settings_issue_max_number({ value }),
      gtNumber: (value) => m.settings_issue_gt_number({ value }),
      ltNumber: (value) => m.settings_issue_lt_number({ value }),
      minChars: (count) => m.settings_issue_min_chars({ count }),
      maxChars: (count) => m.settings_issue_max_chars({ count }),
      minItems: (count) => m.settings_issue_min_items({ count }),
      maxItems: (count) => m.settings_issue_max_items({ count }),
      integer: () => m.settings_issue_int(),
      number: () => m.settings_issue_number(),
      url: () => m.settings_issue_url(),
      email: () => m.settings_issue_email(),
      choice: () => m.settings_issue_choice(),
      invalid: () => m.settings_issue_invalid(),
      dupProfile: (id) => m.settings_issue_dup_profile({ id }),
      secondaryPrimary: () => m.settings_issue_secondary_primary(),
      secondaryNodeId: () => m.settings_issue_secondary_node_id(),
      primaryOnlySecondary: () => m.settings_issue_primary_only_secondary(),
    };
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
}

void test('formatIssue translates structured Zod issues into Italian', async () => {
  const copy = await loadCopy();

  assert.equal(
    formatIssue(
      {
        path: ['outputs', '0', 'label'],
        code: 'invalid_type',
        expected: 'string',
        message: 'Invalid input: expected string, received undefined',
      },
      copy,
    ),
    'Obbligatorio',
  );
  assert.equal(
    formatIssue(
      {
        path: ['outputs', '0', 'match'],
        code: 'too_small',
        origin: 'string',
        minimum: 1,
        inclusive: true,
        message: 'Too small: expected string to have >=1 characters',
      },
      copy,
    ),
    'Obbligatorio',
  );
  assert.equal(
    formatIssue(
      {
        path: ['name'],
        code: 'too_small',
        origin: 'string',
        minimum: 3,
        inclusive: true,
        message: 'Too small: expected string to have >=3 characters',
      },
      copy,
    ),
    'Almeno 3 caratteri',
  );
  assert.equal(
    formatIssue(
      {
        path: ['name'],
        code: 'too_big',
        origin: 'string',
        maximum: 1,
        inclusive: true,
        message: 'Too big: expected string to have <=1 characters',
      },
      copy,
    ),
    'Al massimo 1 carattere',
  );
  assert.equal(
    formatIssue(
      {
        path: ['days'],
        code: 'too_small',
        origin: 'number',
        minimum: 1,
        inclusive: true,
        message: 'Too small: expected number to be >=1',
      },
      copy,
    ),
    'Almeno 1',
  );
  assert.equal(
    formatIssue(
      {
        path: ['days'],
        code: 'too_big',
        origin: 'number',
        maximum: 90,
        inclusive: true,
        message: 'Too big: expected number to be <=90',
      },
      copy,
    ),
    'Al massimo 90',
  );
  assert.equal(
    formatIssue(
      {
        path: ['weight'],
        code: 'too_small',
        origin: 'number',
        minimum: 0,
        inclusive: false,
        message: 'Too small: expected number to be >0',
      },
      copy,
    ),
    'Maggiore di 0',
  );
  assert.equal(
    formatIssue(
      {
        path: ['weight'],
        code: 'too_big',
        origin: 'number',
        maximum: 1,
        inclusive: false,
        message: 'Too big: expected number to be <1',
      },
      copy,
    ),
    'Minore di 1',
  );
  assert.equal(
    formatIssue(
      {
        path: ['items'],
        code: 'too_small',
        origin: 'array',
        minimum: 1,
        inclusive: true,
        message: 'Too small: expected array to have >=1 items',
      },
      copy,
    ),
    'Almeno 1 elemento',
  );
  assert.equal(
    formatIssue(
      {
        path: ['items'],
        code: 'too_big',
        origin: 'array',
        maximum: 5,
        inclusive: true,
        message: 'Too big: expected array to have <=5 items',
      },
      copy,
    ),
    'Al massimo 5 elementi',
  );
  assert.equal(
    formatIssue(
      {
        path: ['count'],
        code: 'invalid_type',
        expected: 'int',
        format: 'safeint',
        message: 'Invalid input: expected int, received number',
      },
      copy,
    ),
    'Inserisci un numero intero',
  );
  assert.equal(
    formatIssue(
      {
        path: ['count'],
        code: 'invalid_type',
        expected: 'number',
        message: 'Invalid input: expected number, received string',
      },
      copy,
    ),
    'Inserisci un numero',
  );
  assert.equal(
    formatIssue({ path: ['url'], code: 'invalid_format', format: 'url', message: 'Invalid URL' }, copy),
    'Indirizzo non valido',
  );
  assert.equal(
    formatIssue({ path: ['email'], code: 'invalid_format', format: 'email', message: 'Invalid email address' }, copy),
    'Indirizzo email non valido',
  );
  assert.equal(
    formatIssue(
      {
        path: ['client'],
        code: 'invalid_value',
        message: 'Invalid option: expected one of "claude"|"codex"',
      },
      copy,
    ),
    'Scelta non valida',
  );
});

void test('formatIssue translates Hub custom English messages, keeps Italian ones, and never shows the default of zod', async () => {
  const copy = await loadCopy();

  assert.equal(
    formatIssue({ path: ['profiles'], code: 'custom', message: 'Duplicate cloud profile id: nvidia' }, copy),
    'Profilo cloud duplicato: nvidia',
  );
  assert.equal(
    formatIssue({ path: ['primary'], code: 'custom', message: 'server.role "secondary" needs server.primary' }, copy),
    "Con ruolo secondary serve l'indirizzo del server principale",
  );
  assert.equal(
    formatIssue({ path: ['nodeId'], code: 'custom', message: 'a secondary needs its own server.nodeId' }, copy),
    'Un nodo secondario richiede un proprio identificativo',
  );
  assert.equal(
    formatIssue(
      { path: ['primary'], code: 'custom', message: 'server.primary is only for server.role "secondary"' },
      copy,
    ),
    'Il server principale vale solo con ruolo secondary',
  );

  // Italian custom messages pass straight through.
  assert.equal(
    formatIssue({ path: ['mail', 'accounts'], message: 'Account sconosciuto' }, copy),
    'Account sconosciuto',
  );

  // A check without a message of its own.
  assert.equal(formatIssue({ path: ['x'], code: 'custom', message: 'Invalid input' }, copy), 'Valore non valido');
});

void test('issue helpers deduplicate repeated texts and route table cell errors to their cells', async () => {
  const copy = await loadCopy();
  const issues = [
    {
      path: ['outputs', '0', 'label'],
      code: 'invalid_type',
      expected: 'string',
      message: 'Invalid input: expected string, received undefined',
    },
    {
      path: ['outputs', '0', 'match'],
      code: 'invalid_type',
      expected: 'string',
      message: 'Invalid input: expected string, received undefined',
    },
  ];

  assert.equal(joinUniqueIssues(issues, copy), 'Obbligatorio');
  assert.equal(issueTextForField(issues, ['outputs'], true, copy), undefined);
  assert.equal(issueTextForCell(issues, ['outputs'], 0, 'label', copy), 'Obbligatorio');
  assert.equal(issueTextForCell(issues, ['outputs'], 0, 'match', copy), 'Obbligatorio');
  assert.equal(issueTextForCell(issues, ['outputs'], 1, 'label', copy), undefined);

  const tableIssue = [{ path: ['rules'], message: 'Serve una regola' }];
  assert.equal(issueTextForField(tableIssue, ['rules'], true, copy), 'Serve una regola');
});
