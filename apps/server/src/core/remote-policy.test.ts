import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkRemotePolicy,
  DEFAULT_REMOTE_POLICY,
  HARD_DENIED_PREFIXES,
  isDeniedByRemotePolicy,
} from './remote-policy.ts';
import { ownerProcedure, protectedProcedure, router } from './trpc.ts';

void test('B10: HARD_DENIED_PREFIXES blocks all 15 reserved core modules even when allowModules includes them', () => {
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

void test('a primaryOnly procedure is denied to a remote caller while its module is allowed', () => {
  const appRouter = router({
    calendar: router({
      events: protectedProcedure.query(() => []),
      brief: router({
        refresh: protectedProcedure
          .meta({ label: 'Aggiorna', description: 'Refresh', primaryOnly: true })
          .mutation(() => 'ok'),
      }),
    }),
  });
  const input = { router: appRouter, allowedModules: new Set(['calendar']), policy: DEFAULT_REMOTE_POLICY };
  assert.equal(checkRemotePolicy({ ...input, path: 'calendar.brief.refresh', kind: 'mutation' }).allowed, false);
  assert.equal(checkRemotePolicy({ ...input, path: 'calendar.events', kind: 'query' }).allowed, true);
});

void test('B10: HARD_DENIED_PREFIXES blocks all 15 reserved core modules even when allowModules includes them', () => {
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

void test('B1: primary-placed modules expose only capability:* actions over the node link', () => {
  const appRouter = router({
    hybrid: router({
      localList: protectedProcedure.meta({ label: 'Lista', description: 'Local list' }).query(() => []),
      openDesktop: ownerProcedure
        .meta({ label: 'Apri', description: 'Desktop launcher', runsOn: 'capability:desktop' })
        .mutation(() => ({ ok: true })),
      desktopPageOnly: ownerProcedure
        .meta({ label: 'Pagina', description: 'Page-only desktop', runsOn: 'capability:desktop', pageOnly: true })
        .mutation(() => ({ ok: true })),
      desktopFeed: protectedProcedure
        .meta({ label: 'Feed', description: 'Live desktop feed', runsOn: 'capability:desktop' })
        .subscription(async function* () {
          await Promise.resolve();
          yield { ok: true };
        }),
      desktopOwnerFeed: ownerProcedure
        .meta({ label: 'Owner feed', description: 'Owner desktop feed', runsOn: 'capability:desktop' })
        .subscription(async function* () {
          await Promise.resolve();
          yield { ok: true };
        }),
    }),
    settings: router({
      sneaky: ownerProcedure
        .meta({ label: 'Sneaky', description: 'Hard denied', runsOn: 'capability:desktop' })
        .mutation(() => ({ ok: true })),
    }),
  });

  const allowed = new Set(['audio']);

  assert.equal(
    checkRemotePolicy({ path: 'hybrid.localList', kind: 'query', router: appRouter, allowedModules: allowed }).allowed,
    false,
  );
  assert.equal(
    checkRemotePolicy({ path: 'hybrid.openDesktop', kind: 'mutation', router: appRouter, allowedModules: allowed })
      .allowed,
    true,
  );
  // A subscription frame targeting a mutation with capability placement is still rejected.
  assert.equal(
    checkRemotePolicy({ path: 'hybrid.openDesktop', kind: 'subscription', router: appRouter, allowedModules: allowed })
      .allowed,
    false,
  );
  // A protected subscription with capability placement is allowed; an owner/deviceForbidden one is not.
  assert.equal(
    checkRemotePolicy({ path: 'hybrid.desktopFeed', kind: 'subscription', router: appRouter, allowedModules: allowed })
      .allowed,
    true,
  );
  assert.equal(
    checkRemotePolicy({
      path: 'hybrid.desktopOwnerFeed',
      kind: 'subscription',
      router: appRouter,
      allowedModules: allowed,
    }).allowed,
    false,
  );
  // pageOnly, denyActions, allowModules, and HARD_DENIED_PREFIXES remain enforced.
  assert.equal(
    checkRemotePolicy({ path: 'hybrid.desktopPageOnly', kind: 'mutation', router: appRouter, allowedModules: allowed })
      .allowed,
    false,
  );
  assert.equal(
    checkRemotePolicy({
      path: 'hybrid.openDesktop',
      kind: 'mutation',
      router: appRouter,
      allowedModules: allowed,
      policy: { ...DEFAULT_REMOTE_POLICY, denyActions: ['hybrid.openDesktop'] },
    }).allowed,
    false,
  );
  assert.equal(
    checkRemotePolicy({
      path: 'hybrid.openDesktop',
      kind: 'mutation',
      router: appRouter,
      allowedModules: allowed,
      policy: { ...DEFAULT_REMOTE_POLICY, allowModules: ['audio'] },
    }).allowed,
    false,
  );
  assert.equal(
    checkRemotePolicy({ path: 'settings.sneaky', kind: 'mutation', router: appRouter, allowedModules: allowed })
      .allowed,
    false,
  );
});

void test('isDeniedByRemotePolicy matches allowModules, denyActions, pageOnly, job, and danger/allowDanger', () => {
  assert.equal(isDeniedByRemotePolicy(DEFAULT_REMOTE_POLICY, { path: 'system.powerOff', danger: true }), true);
  assert.equal(isDeniedByRemotePolicy(DEFAULT_REMOTE_POLICY, { path: 'system.reboot', danger: true }), true);
  assert.equal(isDeniedByRemotePolicy(DEFAULT_REMOTE_POLICY, { path: 'system.suspend', danger: true }), true);
  assert.equal(isDeniedByRemotePolicy(DEFAULT_REMOTE_POLICY, { path: 'system.lock' }), false);

  const allowDangerPolicy = { allowDanger: true, denyActions: ['system.powerOff'] };
  assert.equal(isDeniedByRemotePolicy(allowDangerPolicy, { path: 'system.powerOff', danger: true }), true);
  assert.equal(isDeniedByRemotePolicy(allowDangerPolicy, { path: 'system.reboot', danger: true }), false);
  assert.equal(isDeniedByRemotePolicy(allowDangerPolicy, { path: 'system.suspend', danger: true }), false);

  const allowModulesPolicy = { allowDanger: true, denyActions: [], allowModules: ['audio'] };
  assert.equal(isDeniedByRemotePolicy(allowModulesPolicy, { path: 'audio.setVolume' }), false);
  assert.equal(isDeniedByRemotePolicy(allowModulesPolicy, { path: 'media.next' }), true);

  assert.equal(isDeniedByRemotePolicy(allowDangerPolicy, { path: 'system.pageAct', pageOnly: true }), true);
  assert.equal(isDeniedByRemotePolicy(allowDangerPolicy, { path: 'system.jobAct', job: true }), true);
});
