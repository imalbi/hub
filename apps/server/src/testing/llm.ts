import { coreConfigSchema, type CoreConfig } from '../core/config-schema.ts';
import { createLlmGate } from '../core/llm-gate.ts';
import { createIaService } from '../modules/ia/service.ts';

/** The real `llm` capability over a test's own fetch, for code that router.ts hands it to. */
export function testLlm(
  fetch: typeof globalThis.fetch,
  {
    config = coreConfigSchema.parse({ assistant: { enabled: true } }).assistant,
    gate = createLlmGate(),
    log = { warn() {} },
  }: Partial<Omit<Parameters<typeof createIaService>[0], 'fetch'>> & { config?: CoreConfig['assistant'] } = {},
) {
  return createIaService({ config, fetch, gate, log }).capability;
}
