import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkRemotePolicy, DEFAULT_REMOTE_POLICY, HARD_DENIED_PREFIXES } from './remote-policy.ts';
import { ownerProcedure, protectedProcedure, router } from './trpc.ts';

void test('B10: HARD_DENIED_PREFIXES blocks all 16 reserved core modules even when allowModules includes them', () => {
  const expectedHardDenied = [
    'settings',
    'catalog',
    'devices',
    'pairing',
    'agents',
    'extraction',
    'backup',
    'confirmations',
    'assistant',
    'voice',
    'brief',
    'registry',
    'modules',
    'nodes',
    'jobs',
    'schedules',
  ];
  for (const name of expectedHardDenied) {
    assert.ok(HARD_DENIED_PREFIXES.has(name), `missing hard-denied prefix ${name}`);
    const res = checkRemotePolicy({
      path: `${name}.anything`,
      kind: 'mutation',
      router: router({}),
      allowedModules: new Set([name, 'audio']),
      policy: { ...DEFAULT_REMOTE_POLICY, allowDanger: true, allowModules: [name] },
    });
    assert.equal(res.allowed, false, `${name} should be denied`);
  }
});

void test('B10: checkRemotePolicy enforces capability modules, allowModules, denyActions, danger, pageOnly, job, and subscriptions', () => {
  const appRouter = router({
    audio: router({
      state: protectedProcedure.query(() => ({})),
      onState: protectedProcedure.subscription(async function* () {}),
      ownerSub: ownerProcedure.subscription(async function* () {}),
    }),
    system: router({
      powerOff: protectedProcedure.meta({ label: 'Spegni', description: 'Off', danger: true }).mutation(() => {}),
      reboot: protectedProcedure.meta({ label: 'Riavvia', description: 'Reboot', danger: true }).mutation(() => {}),
      suspend: protectedProcedure.meta({ label: 'Sospendi', description: 'Suspend', danger: true }).mutation(() => {}),
      pageOnlyAct: protectedProcedure.meta({ label: 'Pagina', description: 'Page', pageOnly: true }).mutation(() => {}),
      jobAct: protectedProcedure.meta({ label: 'Job', description: 'Job', job: true }).mutation(() => {}),
    }),
    notes: router({
      add: protectedProcedure.meta({ label: 'Nota', description: 'Note' }).mutation(() => {}),
    }),
  });

  const allowed = new Set(['audio', 'media', 'system']);

  assert.equal(
    checkRemotePolicy({ path: 'audio.state', kind: 'query', router: appRouter, allowedModules: allowed }).allowed,
    true,
  );
  assert.equal(
    checkRemotePolicy({ path: 'notes.add', kind: 'mutation', router: appRouter, allowedModules: allowed }).allowed,
    false,
  );
  assert.equal(
    checkRemotePolicy({
      path: 'audio.state',
      kind: 'query',
      router: appRouter,
      allowedModules: allowed,
      policy: { ...DEFAULT_REMOTE_POLICY, allowModules: ['system'] },
    }).allowed,
    false,
  );

  // Default policy blocks danger and denyActions; allowDanger allows suspend only, never powerOff/reboot.
  assert.equal(
    checkRemotePolicy({ path: 'system.suspend', kind: 'mutation', router: appRouter, allowedModules: allowed }).allowed,
    false,
  );
  const withDanger = { ...DEFAULT_REMOTE_POLICY, allowDanger: true };
  assert.equal(
    checkRemotePolicy({
      path: 'system.suspend',
      kind: 'mutation',
      router: appRouter,
      allowedModules: allowed,
      policy: withDanger,
    }).allowed,
    true,
  );
  assert.equal(
    checkRemotePolicy({
      path: 'system.powerOff',
      kind: 'mutation',
      router: appRouter,
      allowedModules: allowed,
      policy: withDanger,
    }).allowed,
    false,
  );
  assert.equal(
    checkRemotePolicy({
      path: 'system.reboot',
      kind: 'mutation',
      router: appRouter,
      allowedModules: allowed,
      policy: withDanger,
    }).allowed,
    false,
  );

  // pageOnly and job always denied even when allowDanger is true.
  assert.equal(
    checkRemotePolicy({
      path: 'system.pageOnlyAct',
      kind: 'mutation',
      router: appRouter,
      allowedModules: allowed,
      policy: withDanger,
    }).allowed,
    false,
  );
  assert.equal(
    checkRemotePolicy({
      path: 'system.jobAct',
      kind: 'mutation',
      router: appRouter,
      allowedModules: allowed,
      policy: withDanger,
    }).allowed,
    false,
  );

  // Subscriptions must also satisfy remotePolicy and must not be deviceForbidden.
  assert.equal(
    checkRemotePolicy({ path: 'audio.onState', kind: 'subscription', router: appRouter, allowedModules: allowed })
      .allowed,
    true,
  );
  assert.equal(
    checkRemotePolicy({ path: 'audio.ownerSub', kind: 'subscription', router: appRouter, allowedModules: allowed })
      .allowed,
    false,
  );
});
