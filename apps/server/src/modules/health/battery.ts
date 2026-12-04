import { z } from 'zod';
import type { Run } from '../../core/exec.ts';

export type BatteryStatus = {
  level: number;
  temperatureC: number;
};

const batterySchema = z.object({
  percentage: z.number().min(0).max(100),
  temperature: z.number(),
});

/** Parses `termux-battery-status` JSON output; returns null on malformed or incomplete output. */
export function parseBatteryStatus(raw: string): BatteryStatus | null {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = batterySchema.safeParse(parsedJson);
  if (!parsed.success) return null;
  return {
    level: Math.round(parsed.data.percentage),
    temperatureC: Math.round(parsed.data.temperature * 10) / 10,
  };
}

/** Reads phone battery via `termux-battery-status`, returning undefined when absent or timed out. */
export async function readBatteryStatus(run: Run): Promise<BatteryStatus | undefined> {
  const result = await run('termux-battery-status', [], { timeoutMs: 3000 });
  if (result.code !== 0) return undefined;
  return parseBatteryStatus(result.stdout) ?? undefined;
}
