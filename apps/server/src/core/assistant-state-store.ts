import { and, asc, count, desc, eq, gt, inArray, lt, lte, notInArray } from 'drizzle-orm';
import type { Db } from '../db/index.ts';
import { assistantCheckpoints, assistantCheckpointWrites, pendingProposals } from '../db/schema.ts';

export type StoredCheckpointRow = {
  threadId: string;
  checkpointNs: string;
  checkpointId: string;
  parentCheckpointId: string | null;
  type: string;
  checkpoint: string;
  metadataType: string;
  metadata: string;
  createdAt: number;
};

export type StoredWriteRow = {
  threadId: string;
  checkpointNs: string;
  checkpointId: string;
  taskId: string;
  idx: number;
  channel: string;
  taskPath: string;
  type: string;
  value: string;
};

export type StoredProposalRow = {
  id: string;
  threadId: string | null;
  agentId: number;
  name: string;
  action: string;
  label: string;
  inputJson: string;
  deviceForbidden: boolean;
  turnId: number | null;
  writer: string | null;
  expiresAt: number;
  status: 'pending' | 'running';
  createdAt: number;
};

type DbTransaction = Parameters<Db['transaction']>[0] extends (tx: infer Tx) => unknown ? Tx : never;

type CheckpointRow = typeof assistantCheckpoints.$inferSelect;
type WriteRow = typeof assistantCheckpointWrites.$inferSelect;
type ProposalRow = typeof pendingProposals.$inferSelect;

function toProposalStatus(value: string): 'pending' | 'running' {
  return value === 'running' ? 'running' : 'pending';
}

function toStoredCheckpoint(row: CheckpointRow): StoredCheckpointRow {
  return {
    threadId: row.threadId,
    checkpointNs: row.checkpointNs,
    checkpointId: row.checkpointId,
    parentCheckpointId: row.parentCheckpointId,
    type: row.type,
    checkpoint: row.checkpoint,
    metadataType: row.metadataType,
    metadata: row.metadata,
    createdAt: row.createdAt.getTime(),
  };
}

function toStoredWrite(row: WriteRow): StoredWriteRow {
  return {
    threadId: row.threadId,
    checkpointNs: row.checkpointNs,
    checkpointId: row.checkpointId,
    taskId: row.taskId,
    idx: row.idx,
    channel: row.channel,
    taskPath: row.taskPath,
    type: row.type,
    value: row.value,
  };
}

function toStoredProposal(row: ProposalRow): StoredProposalRow {
  return {
    id: row.id,
    threadId: row.threadId,
    agentId: row.agentId,
    name: row.name,
    action: row.action,
    label: row.label,
    inputJson: row.inputJson,
    deviceForbidden: row.deviceForbidden,
    turnId: row.turnId,
    writer: row.writer,
    expiresAt: row.expiresAt.getTime(),
    status: toProposalStatus(row.status),
    createdAt: row.createdAt.getTime(),
  };
}

function deleteThreadAssistantState(tx: DbTransaction, threadId: string): void {
  tx.delete(assistantCheckpointWrites).where(eq(assistantCheckpointWrites.threadId, threadId)).run();
  tx.delete(assistantCheckpoints).where(eq(assistantCheckpoints.threadId, threadId)).run();
}

export function createAssistantStateStore(db: Db) {
  return {
    putCheckpoint(row: StoredCheckpointRow): void {
      db.insert(assistantCheckpoints)
        .values({
          threadId: row.threadId,
          checkpointNs: row.checkpointNs,
          checkpointId: row.checkpointId,
          parentCheckpointId: row.parentCheckpointId,
          type: row.type,
          checkpoint: row.checkpoint,
          metadataType: row.metadataType,
          metadata: row.metadata,
          createdAt: new Date(row.createdAt),
        })
        .onConflictDoUpdate({
          target: [assistantCheckpoints.threadId, assistantCheckpoints.checkpointNs, assistantCheckpoints.checkpointId],
          set: {
            parentCheckpointId: row.parentCheckpointId,
            type: row.type,
            checkpoint: row.checkpoint,
            metadataType: row.metadataType,
            metadata: row.metadata,
            createdAt: new Date(row.createdAt),
          },
        })
        .run();
    },

    getCheckpoint(threadId: string, checkpointNs: string, checkpointId?: string): StoredCheckpointRow | undefined {
      const filters = [
        eq(assistantCheckpoints.threadId, threadId),
        eq(assistantCheckpoints.checkpointNs, checkpointNs),
      ];
      if (checkpointId !== undefined) {
        filters.push(eq(assistantCheckpoints.checkpointId, checkpointId));
      }
      const rows = db
        .select()
        .from(assistantCheckpoints)
        .where(and(...filters))
        .orderBy(desc(assistantCheckpoints.checkpointId))
        .limit(1)
        .all();
      const row = rows[0];
      return row === undefined ? undefined : toStoredCheckpoint(row);
    },

    listCheckpoints(
      threadId: string,
      checkpointNs: string,
      opts: { beforeId?: string; limit?: number } = {},
    ): StoredCheckpointRow[] {
      const filters = [
        eq(assistantCheckpoints.threadId, threadId),
        eq(assistantCheckpoints.checkpointNs, checkpointNs),
      ];
      if (opts.beforeId !== undefined) {
        filters.push(lt(assistantCheckpoints.checkpointId, opts.beforeId));
      }
      const query = db
        .select()
        .from(assistantCheckpoints)
        .where(and(...filters))
        .orderBy(desc(assistantCheckpoints.checkpointId));
      const rows = opts.limit === undefined ? query.all() : query.limit(opts.limit).all();
      return rows.map(toStoredCheckpoint);
    },

    putWrites(rows: StoredWriteRow[]): void {
      if (rows.length === 0) {
        return;
      }
      db.transaction((tx) => {
        for (const row of rows) {
          tx.insert(assistantCheckpointWrites)
            .values({
              threadId: row.threadId,
              checkpointNs: row.checkpointNs,
              checkpointId: row.checkpointId,
              taskId: row.taskId,
              idx: row.idx,
              channel: row.channel,
              taskPath: row.taskPath,
              type: row.type,
              value: row.value,
            })
            .onConflictDoUpdate({
              target: [
                assistantCheckpointWrites.threadId,
                assistantCheckpointWrites.checkpointNs,
                assistantCheckpointWrites.checkpointId,
                assistantCheckpointWrites.taskId,
                assistantCheckpointWrites.idx,
              ],
              set: {
                channel: row.channel,
                taskPath: row.taskPath,
                type: row.type,
                value: row.value,
              },
            })
            .run();
        }
      });
    },

    listWrites(threadId: string, checkpointNs: string, checkpointId: string): StoredWriteRow[] {
      const rows = db
        .select()
        .from(assistantCheckpointWrites)
        .where(
          and(
            eq(assistantCheckpointWrites.threadId, threadId),
            eq(assistantCheckpointWrites.checkpointNs, checkpointNs),
            eq(assistantCheckpointWrites.checkpointId, checkpointId),
          ),
        )
        .orderBy(
          asc(assistantCheckpointWrites.taskPath),
          asc(assistantCheckpointWrites.taskId),
          asc(assistantCheckpointWrites.idx),
        )
        .all();
      return rows.map(toStoredWrite);
    },

    deleteThread(threadId: string): void {
      db.transaction((tx) => {
        deleteThreadAssistantState(tx, threadId);
      });
    },

    saveProposal(row: StoredProposalRow): void {
      db.insert(pendingProposals)
        .values({
          id: row.id,
          threadId: row.threadId,
          agentId: row.agentId,
          name: row.name,
          action: row.action,
          label: row.label,
          inputJson: row.inputJson,
          deviceForbidden: row.deviceForbidden,
          turnId: row.turnId,
          writer: row.writer,
          expiresAt: new Date(row.expiresAt),
          status: row.status,
          createdAt: new Date(row.createdAt),
        })
        .onConflictDoUpdate({
          target: pendingProposals.id,
          set: {
            threadId: row.threadId,
            agentId: row.agentId,
            name: row.name,
            action: row.action,
            label: row.label,
            inputJson: row.inputJson,
            deviceForbidden: row.deviceForbidden,
            turnId: row.turnId,
            writer: row.writer,
            expiresAt: new Date(row.expiresAt),
            status: row.status,
            createdAt: new Date(row.createdAt),
          },
        })
        .run();
    },

    listLiveProposals(nowMs: number): StoredProposalRow[] {
      const rows = db
        .select()
        .from(pendingProposals)
        .where(and(eq(pendingProposals.status, 'pending'), gt(pendingProposals.expiresAt, new Date(nowMs))))
        .orderBy(asc(pendingProposals.createdAt), asc(pendingProposals.id))
        .all();
      return rows.map(toStoredProposal);
    },

    claimProposal(id: string): boolean {
      const rows = db
        .update(pendingProposals)
        .set({ status: 'running' })
        .where(and(eq(pendingProposals.id, id), eq(pendingProposals.status, 'pending')))
        .returning({ id: pendingProposals.id })
        .all();
      return rows.length === 1;
    },

    releaseProposal(id: string): void {
      db.update(pendingProposals)
        .set({ status: 'pending' })
        .where(and(eq(pendingProposals.id, id), eq(pendingProposals.status, 'running')))
        .run();
    },

    countProposalsForThread(threadId: string): number {
      const rows = db
        .select({ total: count() })
        .from(pendingProposals)
        .where(eq(pendingProposals.threadId, threadId))
        .all();
      const [row] = rows;
      return row === undefined ? 0 : row.total;
    },

    deleteProposal(id: string): { deletedThreadId: string | null } {
      return db.transaction((tx) => {
        const rows = tx
          .select({ threadId: pendingProposals.threadId })
          .from(pendingProposals)
          .where(eq(pendingProposals.id, id))
          .all();
        const threadId = rows.length === 0 ? null : rows[0].threadId;
        tx.delete(pendingProposals).where(eq(pendingProposals.id, id)).run();
        if (threadId === null) {
          return { deletedThreadId: null };
        }
        const remaining = tx
          .select({ id: pendingProposals.id })
          .from(pendingProposals)
          .where(eq(pendingProposals.threadId, threadId))
          .all();
        if (remaining.length === 0) {
          deleteThreadAssistantState(tx, threadId);
          return { deletedThreadId: threadId };
        }
        return { deletedThreadId: null };
      });
    },

    /** At start: a save cut short is never offered again, and state nothing waits on goes. */
    dropLeftovers(): void {
      db.transaction((tx) => {
        tx.delete(pendingProposals).where(eq(pendingProposals.status, 'running')).run();
        const waited = tx
          .select({ threadId: pendingProposals.threadId })
          .from(pendingProposals)
          .all()
          .flatMap((row) => (row.threadId === null ? [] : [row.threadId]));
        tx.delete(assistantCheckpointWrites).where(notInArray(assistantCheckpointWrites.threadId, waited)).run();
        tx.delete(assistantCheckpoints).where(notInArray(assistantCheckpoints.threadId, waited)).run();
      });
    },

    pruneExpiredProposals(nowMs: number): {
      deletedIds: string[];
      deletedThreadIds: string[];
    } {
      return db.transaction((tx) => {
        const expired = tx
          .select({
            id: pendingProposals.id,
            threadId: pendingProposals.threadId,
          })
          .from(pendingProposals)
          .where(and(eq(pendingProposals.status, 'pending'), lte(pendingProposals.expiresAt, new Date(nowMs))))
          .all();
        const deletedIds: string[] = [];
        const threadIds = new Set<string>();
        for (const row of expired) {
          deletedIds.push(row.id);
          if (row.threadId !== null) {
            threadIds.add(row.threadId);
          }
        }
        if (deletedIds.length === 0) {
          return { deletedIds: [], deletedThreadIds: [] };
        }
        tx.delete(pendingProposals).where(inArray(pendingProposals.id, deletedIds)).run();
        const deletedThreadIds: string[] = [];
        for (const threadId of threadIds) {
          const remaining = tx
            .select({ id: pendingProposals.id })
            .from(pendingProposals)
            .where(eq(pendingProposals.threadId, threadId))
            .all();
          if (remaining.length === 0) {
            deleteThreadAssistantState(tx, threadId);
            deletedThreadIds.push(threadId);
          }
        }
        return { deletedIds, deletedThreadIds };
      });
    },
  };
}
