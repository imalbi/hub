import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coreConfigSchema } from './config-schema.ts';

void test('MCP is enabled by default and can be disabled', () => {
  assert.equal(coreConfigSchema.parse({}).mcp.enabled, true);
  assert.equal(coreConfigSchema.parse({}).mcp.client, 'claude');
  assert.equal(coreConfigSchema.parse({ mcp: { enabled: false } }).mcp.enabled, false);
  assert.equal(coreConfigSchema.parse({ mcp: { enabled: true, client: 'codex' } }).mcp.client, 'codex');
  assert.equal(coreConfigSchema.safeParse({ mcp: { enabled: true, client: 'other' } }).success, false);
});

void test('the server host is marked for manual changes', () => {
  assert.equal(coreConfigSchema.shape.server.unwrap().shape.host.meta()?.manual, true);
});

void test('server.role defaults to standalone and accepts primary', () => {
  assert.equal(coreConfigSchema.parse({}).server.role, 'standalone');
  assert.equal(coreConfigSchema.parse({ server: { role: 'standalone' } }).server.role, 'standalone');
  assert.equal(coreConfigSchema.parse({ server: { role: 'primary' } }).server.role, 'primary');
  assert.equal(coreConfigSchema.safeParse({ server: { role: 'other' } }).success, false);
  assert.equal(coreConfigSchema.shape.server.unwrap().shape.role.meta()?.manual, true);
});

const secondary = { role: 'secondary', nodeId: 'pc-main', primary: { url: 'https://hub.example.test' } };

function issuePaths(input: unknown) {
  const result = coreConfigSchema.safeParse({ server: input });
  assert.equal(result.success, false, JSON.stringify(input));
  return result.error.issues.map((issue) => issue.path.join('.'));
}

void test('A1: schema accepts a secondary and fills the node defaults', () => {
  const server = coreConfigSchema.parse({ server: secondary }).server;
  assert.equal(server.role, 'secondary');
  assert.equal(server.nodeId, 'pc-main');
  assert.equal(server.primary?.url, 'https://hub.example.test');
  assert.equal(server.primary?.reconnectMs, 5000);
  assert.equal(server.primary?.tokenFile, undefined);
  assert.equal(server.nodeTokenTtlDays, 180);
  assert.deepEqual(server.remotePolicy, { allowDanger: false, denyActions: ['system.powerOff', 'system.reboot'] });
});

void test('A1: default config is still a standalone hub with node defaults', () => {
  const server = coreConfigSchema.parse({}).server;
  assert.equal(server.role, 'standalone');
  assert.equal(server.nodeId, 'hub');
  assert.equal(server.nodeTokenTtlDays, 180);
  assert.equal(server.primary, undefined);
  assert.deepEqual(server.remotePolicy, { allowDanger: false, denyActions: ['system.powerOff', 'system.reboot'] });
});

void test('A1: secondary needs a primary and its own node id; other roles forbid primary', () => {
  assert.ok(issuePaths({ role: 'secondary', nodeId: 'pc-main' }).includes('server.primary'));
  assert.ok(issuePaths({ role: 'secondary', primary: { url: 'https://hub.example.test' } }).includes('server.nodeId'));
  assert.ok(
    issuePaths({ role: 'standalone', primary: { url: 'https://hub.example.test' } }).includes('server.primary'),
  );
  assert.ok(issuePaths({ role: 'primary', primary: { url: 'https://hub.example.test' } }).includes('server.primary'));
});

void test('A1: node fields are validated', () => {
  assert.equal(coreConfigSchema.safeParse({ server: { ...secondary, nodeTokenTtlDays: 0 } }).success, false);
  assert.equal(coreConfigSchema.safeParse({ server: { ...secondary, nodeTokenTtlDays: 366 } }).success, false);
  assert.equal(coreConfigSchema.safeParse({ server: { ...secondary, nodeTokenTtlDays: 365 } }).success, true);
  for (const nodeId of ['PC', '1pc', 'p', 'pc_main', `p${'c'.repeat(32)}`]) {
    assert.equal(coreConfigSchema.safeParse({ server: { ...secondary, nodeId } }).success, false, nodeId);
  }
  for (const url of ['ftp://hub.example.test', 'not a url', 'ws://hub.example.test']) {
    assert.equal(coreConfigSchema.safeParse({ server: { ...secondary, primary: { url } } }).success, false, url);
  }
  assert.equal(
    coreConfigSchema.safeParse({ server: { ...secondary, primary: { url: 'http://192.0.2.10:4180' } } }).success,
    true,
  );
  for (const reconnectMs of [999, 60_001]) {
    const primary = { url: 'https://hub.example.test', reconnectMs };
    assert.equal(coreConfigSchema.safeParse({ server: { ...secondary, primary } }).success, false, String(reconnectMs));
  }
});

void test('A1: the node fields are manual', () => {
  const shape = coreConfigSchema.shape.server.unwrap().shape;
  for (const key of ['nodeId', 'nodeTokenTtlDays', 'primary', 'remotePolicy'] as const) {
    assert.equal(shape[key].meta()?.manual, true, key);
  }
});

void test('assistant.parallel defaults to 1, accepts 1..4, and carries Italian pool metadata', () => {
  assert.equal(coreConfigSchema.parse({}).assistant.parallel, 1);
  for (const parallel of [1, 2, 3, 4]) {
    assert.equal(coreConfigSchema.parse({ assistant: { parallel } }).assistant.parallel, parallel);
  }
  for (const parallel of [0, -1, 5, 1.5]) {
    assert.equal(coreConfigSchema.safeParse({ assistant: { parallel } }).success, false, String(parallel));
  }
  const meta = coreConfigSchema.shape.assistant.unwrap().shape.parallel.meta();
  assert.equal(meta?.title, 'Richieste in parallelo');
  assert.match(meta?.description ?? '', /16k/);
  assert.match(meta?.description ?? '', /-c/);
});
