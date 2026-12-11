import { statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { defineModule } from '../../core/module.ts';
import { protectedProcedure } from '../../core/trpc.ts';
import { readBatteryStatus } from './battery.ts';

async function readFreeDiskBytes(): Promise<number> {
  try {
    const stats = await statfs(homedir());
    return stats.bavail * stats.bsize;
  } catch {
    return 0;
  }
}

export const healthModule = defineModule({
  name: 'health',
  runsOn: 'any',
  create: () => ({
    router: protectedProcedure.query(async ({ ctx }) => {
      const [freeDiskBytes, battery] = await Promise.all([readFreeDiskBytes(), readBatteryStatus(ctx.run)]);
      return {
        ok: true,
        role: ctx.config.server.role,
        uptime: Math.round(process.uptime()),
        freeDiskBytes,
        ...(battery ? { battery } : {}),
      };
    }),
  }),
});
