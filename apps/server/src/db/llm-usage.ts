import { eq, sql } from 'drizzle-orm';
import type { Db } from './index.ts';
import { cloudLimiter, llmUsage } from './schema.ts';
import type { LlmUsageStore } from '../core/llm-gate.ts';
import { CLOUD_WINDOW_MS, DEFAULT_CLOUD_PROFILE, type CloudLimiterStore } from '../core/cloud-limiter.ts';

export { DEFAULT_CLOUD_PROFILE };

export function createLlmUsageStore(db: Db): LlmUsageStore {
  return {
    read(day) {
      return db.select({ count: llmUsage.count }).from(llmUsage).where(eq(llmUsage.day, day)).get()?.count ?? 0;
    },
    increment(day) {
      return db
        .insert(llmUsage)
        .values({ day, count: 1, updatedAt: new Date() })
        .onConflictDoUpdate({ target: llmUsage.day, set: { count: sql`${llmUsage.count} + 1`, updatedAt: new Date() } })
        .returning({ count: llmUsage.count })
        .get().count;
    },
    decrement(day) {
      db.update(llmUsage)
        .set({ count: sql`max(${llmUsage.count} - 1, 0)`, updatedAt: new Date() })
        .where(eq(llmUsage.day, day))
        .run();
    },
  };
}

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
