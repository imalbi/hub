import { eq } from 'drizzle-orm';
import type { Db } from './index.ts';
import { cloudLimiter } from './schema.ts';
import { CLOUD_WINDOW_MS, DEFAULT_CLOUD_PROFILE, type CloudLimiterStore } from '../core/cloud-limiter.ts';

export { DEFAULT_CLOUD_PROFILE };

export function createCloudLimiterStore(db: Db, windowMs = CLOUD_WINDOW_MS): CloudLimiterStore {
  return {
    read(profile = DEFAULT_CLOUD_PROFILE) {
      const row = db.select().from(cloudLimiter).where(eq(cloudLimiter.profile, profile)).get();
      if (!row) return null;
      const calls = Array.isArray(row.callsJson)
        ? row.callsJson.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
        : [];
      return {
        calls,
        pause: { until: row.pausedUntil, nextMs: row.nextPauseMs },
      };
    },
    write(snapshot, now, profile = DEFAULT_CLOUD_PROFILE) {
      const cutoff = now - windowMs;
      const pruned = snapshot.calls.filter((stamp) => stamp > cutoff);
      db.insert(cloudLimiter)
        .values({
          profile,
          callsJson: pruned,
          pausedUntil: snapshot.pause.until,
          nextPauseMs: snapshot.pause.nextMs,
          updatedAt: new Date(now),
        })
        .onConflictDoUpdate({
          target: cloudLimiter.profile,
          set: {
            callsJson: pruned,
            pausedUntil: snapshot.pause.until,
            nextPauseMs: snapshot.pause.nextMs,
            updatedAt: new Date(now),
          },
        })
        .run();
    },
  };
}
