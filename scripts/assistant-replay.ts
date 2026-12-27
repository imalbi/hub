import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { buildCoreContextSummary } from '../apps/server/src/modules/calendar/context.ts';
import { findUngroundedFacts } from '../apps/server/src/core/assistant-grounding.ts';
import { extractFollowUp } from '../apps/server/src/core/assistant-followup.ts';
import { assistantPrompt } from '../apps/server/src/core/assistant-prompt.ts';
import { collectNoteItems } from '../apps/server/src/modules/calendar/brief.ts';
import { openReadOnlyDb } from '../apps/server/src/db/index.ts';
import { createCalendar } from '../apps/server/src/modules/calendar/calendar.ts';

interface TurnRow {
  id: number;
  startedAtMs: number;
  request: string;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_call_id?: string;
  tool_calls?: OpenAiToolCall[];
}

interface OpenAiToolCall {
  id: string;
  name: string;
  argumentsText: string;
}

interface ReplayTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTurnRows(dbPath: string, limit: number): TurnRow[] {
  const sqlite = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = sqlite
      .prepare(
        `SELECT id, started_at, request
         FROM assistant_turns
         WHERE request IS NOT NULL
           AND trim(request) != ''
           AND (conversation_id IS NULL OR (conversation_id NOT LIKE 'ext:%' AND conversation_id NOT LIKE 'probe-%'))
         ORDER BY started_at DESC, id DESC
         LIMIT ?`,
      )
      .all(limit);
    const out: TurnRow[] = [];
    for (const row of rows) {
      if (!isRecord(row)) continue;
      if (typeof row.id !== 'number' || typeof row.started_at !== 'number' || typeof row.request !== 'string') {
        continue;
      }
      out.push({ id: row.id, startedAtMs: row.started_at, request: row.request });
    }
    return out.toReversed();
  } finally {
    sqlite.close();
  }
}

const REPLAY_TOOLS: ReplayTool[] = [
  {
    type: 'function',
    function: {
      name: 'calendar_range',
      description: 'Legge gli impegni del calendario tra due date YYYY-MM-DD.',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string' },
          to: { type: 'string' },
          who: { type: 'string', description: 'owner, all, o nome persona' },
        },
        required: ['from', 'to'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'notes_open',
      description: 'Legge i post-it aperti.',
      parameters: {
        type: 'object',
        properties: {
          forDay: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'hub_askClarification',
      description: 'Chiede chiarimento quando manca un dettaglio essenziale.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string' },
        },
        required: ['question'],
      },
    },
  },
];

function parseToolCalls(raw: unknown): OpenAiToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: OpenAiToolCall[] = [];
  for (const item of raw) {
    if (!isRecord(item) || !isRecord(item.function)) continue;
    if (typeof item.id !== 'string' || typeof item.function.name !== 'string') continue;
    const args = typeof item.function.arguments === 'string' ? item.function.arguments : '{}';
    calls.push({ id: item.id, name: item.function.name, argumentsText: args });
  }
  return calls;
}

function parseJsonObject(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function callEndpoint(
  endpoint: string,
  model: string,
  messages: ChatMessage[],
  tools: ReplayTool[],
  toolChoice: 'auto' | 'none',
  apiKey?: string,
): Promise<{ content: string; toolCalls: OpenAiToolCall[] }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const body: Record<string, unknown> = {
    model,
    stream: false,
    temperature: 0,
    seed: 1,
    messages: messages.map((msg) => ({
      role: msg.role,
      ...(msg.content !== undefined ? { content: msg.content } : {}),
      ...(msg.tool_call_id !== undefined ? { tool_call_id: msg.tool_call_id } : {}),
      ...(msg.tool_calls !== undefined
        ? {
            tool_calls: msg.tool_calls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.argumentsText },
            })),
          }
        : {}),
    })),
    tools,
    tool_choice: toolChoice,
  };

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(240_000),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${endpoint}`);
  }
  const json: unknown = await response.json();
  if (!isRecord(json) || !Array.isArray(json.choices) || !isRecord(json.choices[0])) {
    throw new Error('Unexpected response shape from model endpoint');
  }
  const message = json.choices[0].message;
  if (!isRecord(message)) {
    throw new Error('Missing choices[0].message in model response');
  }
  return {
    content: typeof message.content === 'string' ? message.content : '',
    toolCalls: parseToolCalls(message.tool_calls),
  };
}

function runReadOnlyTool(db: ReturnType<typeof openReadOnlyDb>, turnDate: Date, call: OpenAiToolCall): string {
  const args = parseJsonObject(call.argumentsText);
  if (call.name === 'calendar_range') {
    const today = turnDate.toISOString().slice(0, 10);
    const from = typeof args.from === 'string' ? args.from : today;
    const to = typeof args.to === 'string' ? args.to : from;
    const whoArg = args.who;
    const who: 'owner' | 'all' | string[] =
      whoArg === 'owner' || whoArg === 'all'
        ? whoArg
        : typeof whoArg === 'string' && whoArg.trim()
          ? [whoArg.trim()]
          : Array.isArray(whoArg)
            ? whoArg.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            : 'all';
    const items = createCalendar(db, () => turnDate).range(from, to, who);
    return JSON.stringify(items);
  }
  if (call.name === 'notes_open') {
    const forDay = typeof args.forDay === 'string' ? args.forDay : undefined;
    const items = collectNoteItems(db, { ...(forDay ? { forDay } : {}), limit: 12 });
    return JSON.stringify(items);
  }
  return JSON.stringify({ error: `Tool ${call.name} not executed in read-only replay` });
}

function printUsage(): never {
  process.stderr.write(
    'Usage: node --experimental-strip-types scripts/assistant-replay.ts --db <copy.db> --endpoint <url> [--model <name>] [--limit 100] [--api-key <key>]\n',
  );
  process.exit(1);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      db: { type: 'string' },
      endpoint: { type: 'string' },
      model: { type: 'string', default: 'default' },
      limit: { type: 'string', default: '100' },
      'api-key': { type: 'string' },
    },
  });

  if (!values.db || !values.endpoint) printUsage();
  const limit = Number.parseInt(values.limit ?? '100', 10);
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new Error('--limit must be a positive integer');
  }

  const turns = readTurnRows(values.db, limit);
  const db = openReadOnlyDb(values.db);
  let ungroundedTurns = 0;
  let freeTextTurns = 0;

  let failedTurns = 0;
  for (const turn of turns) {
    try {
      const turnDate = new Date(turn.startedAtMs);
      const summary = buildCoreContextSummary(db, turnDate);
      const systemPrompt = assistantPrompt(turnDate, summary);
      const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: turn.request },
      ];

      const first = await callEndpoint(
        values.endpoint,
        values.model ?? 'default',
        messages,
        REPLAY_TOOLS,
        'auto',
        values['api-key'],
      );

      const calledTools = first.toolCalls.map((call) => call.name);
      const dataChunks = [systemPrompt, turn.request];
      let finalText = '';

      const clarifCall = first.toolCalls.find((call) => call.name === 'hub_askClarification');
      if (clarifCall) {
        const parsed = parseJsonObject(clarifCall.argumentsText);
        finalText = typeof parsed.question === 'string' ? parsed.question : '';
      } else if (first.toolCalls.length === 0) {
        freeTextTurns += 1;
        finalText = extractFollowUp(first.content).text;
      } else {
        const toolMessages: ChatMessage[] = [
          ...messages,
          { role: 'assistant', content: first.content || null, tool_calls: first.toolCalls },
        ];
        for (const call of first.toolCalls) {
          const result = runReadOnlyTool(db, turnDate, call);
          dataChunks.push(result);
          toolMessages.push({ role: 'tool', tool_call_id: call.id, content: result });
        }
        const second = await callEndpoint(
          values.endpoint,
          values.model ?? 'default',
          toolMessages,
          REPLAY_TOOLS,
          'none',
          values['api-key'],
        );
        finalText = extractFollowUp(second.content).text;
      }

      const ungrounded = findUngroundedFacts(finalText, dataChunks.join('\n'));
      if (ungrounded.length > 0) ungroundedTurns += 1;

      const toolsLabel = calledTools.length > 0 ? calledTools.join(',') : 'NONE(free-text)';
      const flagsLabel = ungrounded.length > 0 ? ungrounded.join('; ') : 'ok';
      process.stdout.write(
        `#${turn.id} | tools=[${toolsLabel}] | ungrounded=[${flagsLabel}] | q=${JSON.stringify(turn.request)}\n`,
      );
    } catch (error) {
      failedTurns += 1;
      process.stdout.write(`#${turn.id} | ERROR=[${error instanceof Error ? error.message : String(error)}]\n`);
    }
  }

  process.stdout.write(
    `Summary: turns=${turns.length}, freeText=${freeTextTurns}, ungroundedTurns=${ungroundedTurns}, failedTurns=${failedTurns}\n`,
  );
}

const isEntry = typeof process.argv[1] === 'string' && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isEntry) {
  await main();
}
