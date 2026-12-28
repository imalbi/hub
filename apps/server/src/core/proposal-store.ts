import { and, asc, eq, gt, lte } from 'drizzle-orm';
import type { Db } from '../db/index.ts';
import { pendingProposals } from '../db/schema.ts';

export type StoredProposalRow = typeof pendingProposals.$inferSelect;

/** The assistant's proposals on disk, so a waiting card survives a restart. */
export function createProposalStore(db: Db) {
  return {
    save(row: StoredProposalRow): void {
      db.insert(pendingProposals).values(row).run();
    },

    listLive(nowMs: number): StoredProposalRow[] {
      return db
        .select()
        .from(pendingProposals)
        .where(and(eq(pendingProposals.status, 'pending'), gt(pendingProposals.expiresAt, new Date(nowMs))))
        .orderBy(asc(pendingProposals.createdAt), asc(pendingProposals.id))
        .all();
    },

    /** False when another tap already took it. */
    claim(id: string): boolean {
      const rows = db
        .update(pendingProposals)
        .set({ status: 'running' })
        .where(and(eq(pendingProposals.id, id), eq(pendingProposals.status, 'pending')))
        .returning({ id: pendingProposals.id })
        .all();
      return rows.length === 1;
    },

    release(id: string): void {
      db.update(pendingProposals).set({ status: 'pending' }).where(eq(pendingProposals.id, id)).run();
    },

    delete(id: string): void {
      db.delete(pendingProposals).where(eq(pendingProposals.id, id)).run();
    },

    /** At start: a save cut short may have written, so it is never offered again. */
    dropInterrupted(): void {
      db.delete(pendingProposals).where(eq(pendingProposals.status, 'running')).run();
    },

    pruneExpired(nowMs: number): string[] {
      return db
        .delete(pendingProposals)
        .where(and(eq(pendingProposals.status, 'pending'), lte(pendingProposals.expiresAt, new Date(nowMs))))
        .returning({ id: pendingProposals.id })
        .all()
        .map((row) => row.id);
    },
  };
}
