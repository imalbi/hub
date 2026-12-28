import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { resolveNode } from './auth.ts';
import { OFFSITE_HEADER } from './offsite.ts';
import { StageRestoreError, type ReplicaPrimary } from './replica-primary.ts';
import type { ServerPrivacy } from './server-privacy.ts';
import { RESTART_EXIT_CODE } from './settings-router.ts';

const MERGE_BASE_PATTERN = /^[0-9a-f]{64}$/;

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return value !== null && typeof value === 'object' && Symbol.asyncIterator in value;
}

async function* limitArchiveStream(source: AsyncIterable<unknown>, maxBytes: number): AsyncGenerator<Uint8Array> {
  let received = 0;
  for await (const chunk of source) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : chunk instanceof Uint8Array ? chunk : null;
    if (!bytes) throw new StageRestoreError(400, 'Invalid restore stream chunk');
    received += bytes.byteLength;
    if (received > maxBytes) {
      throw new StageRestoreError(413, 'Restore archive exceeds size limit');
    }
    yield bytes;
  }
}

/** The `/node/backup` scope, mounted only on primary: node token and origin checks stay exactly as in server.ts. */
export function registerReplicaBackupRoutes({
  scope,
  app,
  replicaPrimary,
  privacy,
  onOffsite,
  maxRestoreBytes,
  resolveNodeHeader,
  stripQuery,
  deps,
}: {
  scope: FastifyInstance;
  app: FastifyInstance;
  replicaPrimary: ReplicaPrimary;
  privacy: () => ServerPrivacy;
  /** The PC's last copy outside home, as it says it. */
  onOffsite: (at: number) => Promise<void>;
  maxRestoreBytes: number;
  resolveNodeHeader: (authorization: string | undefined) => ReturnType<typeof resolveNode>;
  stripQuery: (url: string | undefined) => string;
  deps: { exit?: (code: number) => void };
}) {
  scope.register(
    async (backupScope) => {
      backupScope.addContentTypeParser('application/octet-stream', (_req, payload, done) => {
        done(null, payload);
      });
      backupScope.addHook('onRequest', async (req, reply) => {
        if (req.headers.origin !== undefined) {
          app.log.warn({ url: stripQuery(req.url) }, 'Node backup request refused: origin not allowed');
          return reply.code(403).send({ error: 'Origin not allowed' });
        }
        const peer = await resolveNodeHeader(req.headers.authorization);
        if (!peer) {
          app.log.warn({ url: stripQuery(req.url) }, 'Node backup request refused: forbidden');
          return reply.code(403).send({ error: 'Forbidden' });
        }
        return undefined;
      });
      backupScope.get('/manifest', async (req, reply) => {
        const offsite = Number(req.headers[OFFSITE_HEADER]);
        if (Number.isSafeInteger(offsite) && offsite > 0 && offsite <= Date.now() + 300_000) {
          // A full disk here must not stop the copy the PC came for.
          await onOffsite(offsite).catch((error: unknown) => app.log.warn({ err: error }, 'Off-site time not kept'));
        }
        reply.header('Cache-Control', 'no-store');
        return replicaPrimary.getManifest();
      });
      // Beside the manifest, not in it: its schema is strict, and an older PC would refuse the whole copy.
      backupScope.get('/privacy', async (_req, reply) => {
        reply.header('Cache-Control', 'no-store');
        return privacy();
      });
      backupScope.get('/latest', async (_req, reply) => {
        const { stream } = await replicaPrimary.openArchive();
        reply.header('Content-Type', 'application/octet-stream');
        reply.header('Cache-Control', 'no-store');
        return reply.send(stream);
      });
      backupScope.post('/restore', { bodyLimit: maxRestoreBytes }, async (req, reply) => {
        const contentType = req.headers['content-type'];
        const mediaType = typeof contentType === 'string' ? contentType.split(';')[0]?.trim().toLowerCase() : '';
        if (mediaType !== 'application/octet-stream') {
          return reply.code(415).send({ error: 'Content-Type must be application/octet-stream' });
        }
        const rawMergeBase = req.headers['x-hub-merge-base'];
        let mergeBase: string | undefined;
        if (rawMergeBase !== undefined) {
          if (typeof rawMergeBase !== 'string' || !MERGE_BASE_PATTERN.test(rawMergeBase)) {
            return reply.code(400).send({ error: 'Invalid merge base header' });
          }
          mergeBase = rawMergeBase;
        }
        if (!isAsyncIterable(req.body)) {
          return reply.code(400).send({ error: 'Missing archive body' });
        }
        try {
          const staged = await replicaPrimary.stageRestore(
            Readable.from(limitArchiveStream(req.body, maxRestoreBytes)),
            {
              maxBytes: maxRestoreBytes,
              mergeBase,
            },
          );
          if (deps.exit) {
            reply.raw.once('finish', () => deps.exit?.(RESTART_EXIT_CODE));
          }
          return { ok: true, files: staged.files, bytes: staged.bytes };
        } catch (error) {
          if (error instanceof StageRestoreError) {
            return reply.code(error.status).send({ error: error.message });
          }
          throw error;
        }
      });
    },
    { prefix: '/node/backup' },
  );
}
