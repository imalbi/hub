import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { buildServer } from './server.ts';
import { activeCloud } from './modules/ia/service.ts';
import { createFakeDesktop } from './testing/fake-desktop.ts';
import { assistantPrompt } from './core/assistant-prompt.ts';
import { assistantTools } from './core/assistant-tools.ts';
import { deniedPrefixes } from './core/assistant.ts';
import { configFilePath, loadConfig } from './core/config.ts';
import { LlmHttpError, cloudChat, localChat } from './core/llm-http.ts';
import { assistantCases, type AssistantCase } from './assistant-cases.ts';

const action = z.object({
  path: z.string(),
  kind: z.string(),
  label: z.string(),
  description: z.string(),
  danger: z.boolean().default(false),
  schema: z.object({}).loose().nullable(),
});
type Call = { function: { name: string; arguments: Record<string, unknown> } };

export type EvalArgs = {
  promptPath?: string;
  repeat: number;
  model?: string;
  cloud: boolean;
};

export function parseEvalArgs(argv: readonly string[]): EvalArgs {
  let promptPath: string | undefined;
  let repeat = 1;
  let model: string | undefined;
  let cloud = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cloud') {
      cloud = true;
    } else if (arg === '--prompt') {
      const next = argv[++i];
      if (!next) throw new Error('Missing --prompt file');
      promptPath = next;
    } else if (arg === '--model') {
      const next = argv[++i];
      if (!next) throw new Error('Missing --model value');
      model = next;
    } else if (arg === '--repeat') {
      const next = argv[++i];
      const parsed = Number(next);
      if (!Number.isInteger(parsed) || parsed < 1) throw new Error('Invalid --repeat');
      repeat = parsed;
    } else if (arg !== undefined) {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    ...(promptPath !== undefined && { promptPath }),
    ...(model !== undefined && { model }),
    repeat,
    cloud,
  };
}

export function matches(test: AssistantCase, calls: Call[]) {
  return (
    calls.length === test.calls.length &&
    test.calls.every((expected, index) => {
      const actual = calls[index]?.function;
      if (!actual || !expected.paths.some((path) => path.replaceAll('.', '_') === actual.name)) return false;
      if (expected.without && expected.without in actual.arguments) return false;
      return Object.entries(expected.args ?? {}).every(([key, wanted]) => {
        const got = actual.arguments[key];
        if (typeof wanted === 'object' && 'equals' in wanted) return isDeepStrictEqual(got, wanted.equals);
        if (typeof wanted === 'object')
          return (
            typeof got === 'string' &&
            ('contains' in wanted ? got.toLowerCase().includes(wanted.contains) : got.startsWith(wanted.starts))
          );
        return got === wanted || (key === 'value' && wanted === 40 && got === 0.4);
      });
    })
  );
}

/** Formats actual calls for eval logs, keeping only keys expected by the test case. */
export function formatActualCalls(test: AssistantCase, calls: readonly Call[]): string {
  if (calls.length === 0) return '(none)';
  const matchedKeys = new Set<string>();
  for (const expected of test.calls) {
    for (const key of Object.keys(expected.args ?? {})) matchedKeys.add(key);
  }
  return calls
    .map((call) => {
      const { name, arguments: args } = call.function;
      const picked: Record<string, unknown> = {};
      for (const key of matchedKeys) {
        if (Object.hasOwn(args, key)) picked[key] = args[key];
      }
      return Object.keys(picked).length > 0 ? `${name}(${JSON.stringify(picked)})` : name;
    })
    .join(', ');
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[rank] ?? 0);
}

export function shouldFailEval(input: {
  repeat: number;
  current: readonly boolean[];
  candidate?: readonly boolean[];
}): boolean {
  const currentScore = input.current.filter(Boolean).length;
  if (input.repeat === 1 && currentScore < 19) return true;
  if (input.candidate !== undefined) {
    const regressed = input.current.some((passed, index) => passed && !input.candidate?.[index]);
    if (regressed) return true;
    if (input.repeat === 1 && input.candidate.filter(Boolean).length < 19) return true;
  }
  return false;
}

type EvalFailure = { sentence: string; actual: string };

function printRunSummary(
  label: string,
  run: { results: readonly boolean[]; refused: number; latencies: readonly number[]; failures: readonly EvalFailure[] },
) {
  const passed = run.results.filter(Boolean).length;
  const medianMs = percentile(run.latencies, 50);
  const p90Ms = percentile(run.latencies, 90);
  process.stdout.write(
    `${label}: ${passed}/${assistantCases.length} (median ${medianMs}ms, p90 ${p90Ms}ms); refused unknown calls: ${run.refused}\n`,
  );
  for (const failure of run.failures) {
    process.stdout.write(`  fail: ${failure.sentence} -> ${failure.actual}\n`);
  }
}

async function main() {
  process.env.NODE_ENV = 'test';
  const args = parseEvalArgs(process.argv.slice(2));
  const config = loadConfig(configFilePath());
  const localModel = args.model ?? config.assistant.model;
  const numCtx = config.assistant.numCtx;
  const cloud = activeCloud(config.assistant);
  const cloudUrl = cloud?.url || process.env.HUB_CLOUD_URL || '';
  const cloudModel = cloud?.model || process.env.HUB_CLOUD_MODEL || '';
  const cloudApiKey = cloud?.apiKey || process.env.HUB_CLOUD_API_KEY || '';
  if (args.cloud && (!cloudUrl || !cloudModel || !cloudApiKey)) {
    throw new Error(
      'Cloud eval requires assistant.cloud.url, model, and apiKey (or HUB_CLOUD_URL, HUB_CLOUD_MODEL, HUB_CLOUD_API_KEY)',
    );
  }
  const minIntervalMs = Math.ceil(60_000 / Math.max(1, cloud?.perMinute ?? 30));
  let nextCloudAt = 0;

  const candidate = args.promptPath !== undefined ? await readFile(args.promptPath, 'utf8') : undefined;
  const app = buildServer({ dbPath: ':memory:', deps: { run: createFakeDesktop() } });
  let actions;
  try {
    const result = await app.inject('/trpc/registry.list');
    const envelope = z.object({ result: z.object({ data: z.array(action) }) }).parse(result.json());
    actions = envelope.result.data.filter(
      (item) => item.kind === 'mutation' && !deniedPrefixes.includes(item.path.split('.')[0] ?? ''),
    );
  } finally {
    await app.close();
  }
  for (const [path, label, properties] of [
    ['hue.setPower', 'Accendi o spegni la luce', { on: { type: 'boolean' } }],
    ['hue.setBrightness', 'Imposta luminosità', { percent: { type: 'number' } }],
    ['lavoro.raccogli', 'Cerca nuovi annunci di lavoro', {}],
    [
      'study.redoDay',
      'Today only: when the user says how much time is left today ("mi sono svegliato tardi, ho tre ore", "oggi niente studio"), fit the study of today into those minutes and move the other blocks to the next study days',
      {
        minutes: {
          type: 'integer',
          minimum: 0,
          maximum: 720,
          description: 'Minutes left for study today, breaks included: "tre ore" is 180, no study at all is 0',
        },
      },
    ],
    [
      'study.setDayOff',
      'Mark or unmark an upcoming date as a study day off',
      { date: { type: 'string' }, off: { type: 'boolean' } },
    ],
  ] as const)
    actions.push({
      path,
      kind: 'mutation',
      label,
      description: label,
      danger: false,
      schema: { type: 'object', properties },
    });

  const tools = assistantTools(actions);
  const offered = new Set(tools.map((tool) => tool.function.name));
  const date = new Date(2026, 10, 16, 12);
  const original = assistantPrompt(date);

  const score = async (prompt: string) => {
    const results: boolean[] = [];
    const latencies: number[] = [];
    const failures: EvalFailure[] = [];
    let refused = 0;
    for (const test of assistantCases) {
      let right = true;
      let lastCalls: Call[] = [];
      let errored = false;
      for (let n = 0; n < args.repeat; n++) {
        if (args.cloud) {
          const waitMs = nextCloudAt - Date.now();
          if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
          nextCloudAt = Date.now() + minIntervalMs;
        }
        const messages = [
          { role: 'system' as const, content: prompt },
          { role: 'user' as const, content: test.sentence },
        ];
        const startedAt = performance.now();
        const ask = () =>
          args.cloud
            ? cloudChat(
                fetch,
                // Streamed and with the profile's reasoning, as Hub asks it.
                { model: cloudModel, numCtx, messages, tools, onData() {}, signal: AbortSignal.timeout(30_000) },
                { url: cloudUrl, apiKey: cloudApiKey, reasoning: cloud?.reasoning },
              )
            : localChat(fetch, { model: localModel, numCtx, messages, tools, signal: AbortSignal.timeout(60_000) });
        // One transient provider failure must not end a long run: retry once, then count the case as failed.
        const result = await ask()
          .catch(() => ask())
          .catch(() => undefined);
        if (result === undefined) {
          right = false;
          lastCalls = [];
          errored = true;
          continue;
        }
        latencies.push(performance.now() - startedAt);
        if (!args.cloud && (result.promptEvalCount === undefined || result.promptEvalCount >= numCtx - 512)) {
          right = false;
        }
        refused += result.calls.filter((item) => !offered.has(item.function.name)).length;
        lastCalls = result.calls;
        right = matches(test, result.calls) && right;
      }
      results.push(right);
      if (!right)
        failures.push({
          sentence: test.sentence,
          actual: errored ? '(provider error)' : formatActualCalls(test, lastCalls),
        });
    }
    return { results, refused, latencies, failures };
  };

  const targetLabel = args.cloud ? 'Cloud' : 'Local';
  const current = await score(original);
  printRunSummary(targetLabel, current);

  let candidateResults: boolean[] | undefined;
  if (candidate !== undefined) {
    const next = await score(candidate);
    candidateResults = next.results;
    printRunSummary(`Candidate ${targetLabel}`, next);
    for (const [index, test] of assistantCases.entries()) {
      if (current.results[index] !== next.results[index]) {
        process.stdout.write(`${current.results[index] ? 'regression' : 'improvement'}: ${test.sentence}\n`);
      }
    }
  }
  if (shouldFailEval({ repeat: args.repeat, current: current.results, candidate: candidateResults })) {
    process.exitCode = 1;
  }
}

if (import.meta.url === new URL(process.argv[1] ?? '', 'file://').href)
  main().catch((error: unknown) => {
    const base = error instanceof Error ? error.message : 'Assistant evaluation failed';
    const message =
      error instanceof LlmHttpError
        ? `${base} (status ${error.status ?? 'none'}${error.detail ? `: ${error.detail}` : ''})`
        : base;
    console.error(`Assistant evaluation failed: ${message}`);
    process.exitCode = 1;
  });
