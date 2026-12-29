import { statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { defineModule } from '../../core/module.ts';
import { protectedProcedure } from '../../core/trpc.ts';
import { readBatteryStatus } from './battery.ts';

/** Undefined when the read fails, so that it is never mistaken for a full disk. */
export async function readFreeDiskBytes(): Promise<number | undefined> {
  try {
    const stats = await statfs(homedir());
    return stats.bavail * stats.bsize;
  } catch {
    return undefined;
  }
}

export const healthModule = defineModule({
  name: 'health',
  benefit: 'lo stato del server: se risponde, da quanto, disco e batteria',
  runsOn: 'any',
  create: () => ({
    router: protectedProcedure.query(async ({ ctx }) => {
      const [freeDiskBytes, battery] = await Promise.all([readFreeDiskBytes(), readBatteryStatus(ctx.run)]);
      return {
        ok: true,
        role: ctx.config.server.role,
        uptime: Math.round(process.uptime()),
        freeDiskBytes: freeDiskBytes ?? 0,
        ...(battery ? { battery: { level: battery.level, temperatureC: battery.temperatureC } } : {}),
      };
    }),
  }),
});
