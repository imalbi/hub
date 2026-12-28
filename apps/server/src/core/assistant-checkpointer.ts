import type { RunnableConfig } from '@langchain/core/runnables';
import {
  BaseCheckpointSaver,
  type Checkpoint,
  type CheckpointMetadata,
  type CheckpointTuple,
} from '@langchain/langgraph';
import { z } from 'zod';
import type { createAssistantStateStore, StoredCheckpointRow, StoredWriteRow } from './assistant-state-store.ts';

type ListOptions = Parameters<BaseCheckpointSaver['list']>[1];
type ChannelVersions = Parameters<BaseCheckpointSaver['put']>[3];
type PendingWrite = Parameters<BaseCheckpointSaver['putWrites']>[1][number];
type CheckpointPendingWrite = NonNullable<CheckpointTuple['pendingWrites']>[number];

const configurableSchema = z.object({
  thread_id: z.string().min(1),
  checkpoint_ns: z.string().optional(),
  checkpoint_id: z.string().optional(),
});

const checkpointSchema = z.object({
  v: z.number(),
  id: z.string(),
  ts: z.string(),
  channel_values: z.record(z.string(), z.unknown()),
  channel_versions: z.record(z.string(), z.union([z.number(), z.string()])),
  versions_seen: z.record(z.string(), z.record(z.string(), z.union([z.number(), z.string()]))),
});

const metadataSchema = z
  .object({
    source: z.enum(['input', 'loop', 'update', 'fork']),
    step: z.number(),
    parents: z.record(z.string(), z.string()),
  })
  .passthrough();

function encodeBytes(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function decodeBytes(encoded: string): Uint8Array {
  return Uint8Array.from(Buffer.from(encoded, 'base64'));
}

function readConfigurable(config: RunnableConfig) {
  const parsed = configurableSchema.safeParse(config.configurable);
  if (!parsed.success) return null;
  return {
    threadId: parsed.data.thread_id,
    checkpointNs: parsed.data.checkpoint_ns ?? '',
    checkpointId: parsed.data.checkpoint_id,
  };
}

/**
 * LangGraph checkpoint saver backed by Hub's SQLite tables (`assistant_checkpoints` and
 * `assistant_checkpoint_writes`). Each turn uses its own thread id, deleted when the turn ends
 * or when its last waiting proposal is confirmed, denied, or expires.
 */
export class SqliteCheckpointSaver extends BaseCheckpointSaver {
  private readonly store: ReturnType<typeof createAssistantStateStore>;
  private readonly now: () => number;

  constructor(store: ReturnType<typeof createAssistantStateStore>, now: () => number = Date.now) {
    super();
    this.store = store;
    this.now = now;
  }

  private async toTuple(row: StoredCheckpointRow): Promise<CheckpointTuple> {
    const rawCheckpoint: unknown = await this.serde.loadsTyped(row.type, decodeBytes(row.checkpoint));
    const rawMetadata: unknown = await this.serde.loadsTyped(row.metadataType, decodeBytes(row.metadata));
    const checkpoint: Checkpoint = checkpointSchema.parse(rawCheckpoint);
    const metadata: CheckpointMetadata = metadataSchema.parse(rawMetadata);
    const writeRows = this.store.listWrites(row.threadId, row.checkpointNs, row.checkpointId);
    const pendingWrites: CheckpointPendingWrite[] = [];
    for (const writeRow of writeRows) {
      const value: unknown = await this.serde.loadsTyped(writeRow.type, decodeBytes(writeRow.value));
      pendingWrites.push([writeRow.taskId, writeRow.channel, value]);
    }
    return {
      config: {
        configurable: {
          thread_id: row.threadId,
          checkpoint_ns: row.checkpointNs,
          checkpoint_id: row.checkpointId,
        },
      },
      checkpoint,
      metadata,
      ...(row.parentCheckpointId !== null
        ? {
            parentConfig: {
              configurable: {
                thread_id: row.threadId,
                checkpoint_ns: row.checkpointNs,
                checkpoint_id: row.parentCheckpointId,
              },
            },
          }
        : {}),
      pendingWrites,
    };
  }

  override async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const target = readConfigurable(config);
    if (!target) return undefined;
    const row = this.store.getCheckpoint(target.threadId, target.checkpointNs, target.checkpointId);
    return row ? this.toTuple(row) : undefined;
  }

  override async *list(config: RunnableConfig, options?: ListOptions): AsyncGenerator<CheckpointTuple> {
    const target = readConfigurable(config);
    if (!target) return;
    const beforeTarget = options?.before ? readConfigurable(options.before) : null;
    const rows = this.store.listCheckpoints(target.threadId, target.checkpointNs, {
      ...(beforeTarget?.checkpointId !== undefined ? { beforeId: beforeTarget.checkpointId } : {}),
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    });
    for (const row of rows) {
      yield await this.toTuple(row);
    }
  }

  override async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    _newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    const target = readConfigurable(config);
    if (!target) throw new Error('Missing thread_id in checkpoint config');
    const [type, checkpointBytes] = await this.serde.dumpsTyped(checkpoint);
    const [metadataType, metadataBytes] = await this.serde.dumpsTyped(metadata);
    this.store.putCheckpoint({
      threadId: target.threadId,
      checkpointNs: target.checkpointNs,
      checkpointId: checkpoint.id,
      parentCheckpointId: target.checkpointId ?? null,
      type,
      checkpoint: encodeBytes(checkpointBytes),
      metadataType,
      metadata: encodeBytes(metadataBytes),
      createdAt: this.now(),
    });
    return {
      configurable: {
        thread_id: target.threadId,
        checkpoint_ns: target.checkpointNs,
        checkpoint_id: checkpoint.id,
      },
    };
  }

  override async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
    taskPath = '',
  ): Promise<void> {
    const target = readConfigurable(config);
    if (!target || target.checkpointId === undefined) return;
    const rows: StoredWriteRow[] = [];
    for (let idx = 0; idx < writes.length; idx += 1) {
      const entry = writes[idx];
      if (!entry) continue;
      const [channel, value] = entry;
      const [type, valueBytes] = await this.serde.dumpsTyped(value);
      rows.push({
        threadId: target.threadId,
        checkpointNs: target.checkpointNs,
        checkpointId: target.checkpointId,
        taskId,
        idx,
        channel,
        taskPath,
        type,
        value: encodeBytes(valueBytes),
      });
    }
    this.store.putWrites(rows);
  }

  /** A turn's end: the state stays only while a saved proposal can close it later. */
  async deleteUnlessProposed(threadId: string): Promise<void> {
    if (this.store.countProposalsForThread(threadId) === 0) await this.deleteThread(threadId);
  }

  override async deleteThread(threadId: string): Promise<void> {
    this.store.deleteThread(threadId);
  }
}
