import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { z } from 'zod';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ToolSchema,
  ErrorCode,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { callTRPCProcedure, type AnyRouter } from '@trpc/server';
import type { FastifyInstance } from 'fastify';
import { isAllowedOrigin } from './origin.ts';
import { extractToken, hasAgentPcAccess, isHostTokenPeer, resolveAgent, type IsLoopback } from './auth.ts';
import type { Db } from '../db/index.ts';
import { listActions } from './registry.ts';
import { callAgentAction, listAgentActions, type ActionRefused } from './agent-action.ts';
import { isClosedToAgents } from './agent-privacy.ts';
import type { Context } from './trpc.ts';
import type { createConfirmations } from './confirmations.ts';

function mcpToolName(path: string): string {
  return path.replaceAll('.', '_');
}

export function registerMcp(
  app: FastifyInstance,
  origins: readonly string[],
  isLoopback: IsLoopback,
  db: Db,
  router: AnyRouter,
  confirmations: ReturnType<typeof createConfirmations>,
  baseContext: Omit<Context, 'client' | 'remoteAddress'>,
  hidden: () => ReadonlySet<string> | Promise<ReadonlySet<string>> = () => new Set(),
  hostToken?: string,
  isRefused?: ActionRefused,
) {
  app.all('/mcp', async (req, reply) => {
    if (req.headers.origin !== undefined && !isAllowedOrigin(req.headers.origin, origins))
      return reply.code(403).send({ error: 'Origin not allowed' });
    const token = extractToken(req.headers.authorization, null);
    const resolved = await resolveAgent(db, token);
    const isLocal = isLoopback(req) || isHostTokenPeer(req, token, hostToken);
    if (!isLocal && resolved.kind !== 'agent') return reply.code(401).send({ error: 'Agent token required' });
    const client = resolved.kind === 'agent' ? resolved : { kind: 'agent' as const, agentId: 0, name: 'Locale' };
    if (req.method === 'GET') return reply.code(405).send();
    const server = new Server({ name: 'hub', version: '1' }, { capabilities: { tools: {}, resources: {} } });
    // tRPC exposes its procedures through _def, as in registry.ts.
    // oxlint-disable-next-line no-underscore-dangle
    const procedures = router._def.procedures;
    const resources = Object.entries(procedures).flatMap(([path, procedure]) => {
      if (isClosedToAgents(baseContext.config, path)) return [];
      const separator = path.lastIndexOf('.');
      const parent = path.slice(0, separator);
      const field = path.slice(separator + 1);
      const subscription = procedures[`${parent}.on${field.charAt(0).toUpperCase()}${field.slice(1)}`];
      if (!subscription || typeof procedure !== 'function' || !('_def' in procedure)) return [];
      // oxlint-disable-next-line no-underscore-dangle
      const definition = procedure._def;
      if (z.object({ meta: z.object({ pageOnly: z.literal(true) }) }).safeParse(definition).success) return [];
      if (
        typeof definition !== 'object' ||
        definition === null ||
        !('type' in definition) ||
        definition.type !== 'query' ||
        !('inputs' in definition) ||
        !Array.isArray(definition.inputs) ||
        definition.inputs.length
      )
        return [];
      const name = field === 'state' ? parent : `${parent}/${field}`;
      return [{ uri: `hub://${name}`, name, path }];
    });
    server.setRequestHandler(ListResourcesRequestSchema, () => ({
      resources: resources.map(({ uri, name }) => ({ uri, name, mimeType: 'application/json' })),
    }));
    server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
      const resource = resources.find(({ uri }) => uri === params.uri);
      if (!resource) throw new McpError(ErrorCode.InvalidParams, 'Unknown resource');
      const result = await callTRPCProcedure({
        router,
        path: resource.path,
        type: 'query',
        ctx: { ...baseContext, client, remoteAddress: req.socket.remoteAddress ?? '' },
        getRawInput: async () => undefined,
        signal: undefined,
        batchIndex: 0,
      });
      return {
        contents: [{ uri: resource.uri, mimeType: 'application/json', text: JSON.stringify(result) ?? 'null' }],
      };
    });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      // A tool the agent would be refused for policy reasons is not offered (tools/call still refuses it).
      const launchers = await hasAgentPcAccess(db, client);
      return {
        tools: listAgentActions(router, await hidden(), isRefused)
          .filter(
            (action) =>
              !action.pageOnly &&
              !isClosedToAgents(baseContext.config, action.path) &&
              (!action.ownerOnly || (action.desktopLauncher && launchers)),
          )
          .map((action) =>
            ToolSchema.parse({
              name: mcpToolName(action.path),
              description: action.description,
              inputSchema: action.schema ?? { type: 'object' },
            }),
          ),
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const actionPath =
        listActions(router)
          .filter((action) => !action.pageOnly)
          .find((action) => action.path === params.name || mcpToolName(action.path) === params.name)?.path ??
        params.name;
      const { result, isError } = await callAgentAction(
        router,
        confirmations,
        { ...baseContext, client, remoteAddress: req.socket.remoteAddress ?? '' },
        client,
        actionPath,
        params.arguments,
      );
      return { content: [{ type: 'text', text: JSON.stringify(result) ?? 'null' }], ...(isError && { isError: true }) };
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
    const request = new Request('http://localhost/mcp', { method: req.method, headers });
    const response = await transport.handleRequest(request, { parsedBody: req.body });
    response.headers.forEach((value, name) => {
      reply.header(name, value);
    });
    const body = await response.text();
    await server.close();
    return reply.code(response.status).send(body);
  });
}
