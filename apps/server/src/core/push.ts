import { TRPCError } from '@trpc/server';
import { and, eq, or } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { z } from 'zod';
import type { Db } from '../db/index.ts';
import { pushSubscriptions, pushVapid } from '../db/schema.ts';
import type { NodeRole } from './config-schema.ts';
import { ownerProcedure, router } from './trpc.ts';

export const PUSH_ENDPOINT_MAX = 2048;
export const PUSH_TITLE_MAX = 120;
export const PUSH_LINK_MAX = 512;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export const pushSubscriptionInputSchema = z.object({
  endpoint: z
    .string()
    .trim()
    .min(1)
    .max(PUSH_ENDPOINT_MAX)
    .refine((value) => {
      if (/[\s\0]/.test(value)) return false;
      const parsed = URL.parse(value);
      return parsed !== null && parsed.protocol === 'https:' && Boolean(parsed.hostname);
    }, 'Push endpoint must be an https URL'),
  keys: z.object({
    p256dh: z.string().trim().min(1).max(256),
    auth: z.string().trim().min(1).max(128),
  }),
});

export type PushSubscriptionInput = z.infer<typeof pushSubscriptionInputSchema>;

export type PushRequest = {
  endpoint: string;
  method: string;
  headers: Record<string, string>;
  body: Buffer | null;
};

export type PushSendTransport = (request: PushRequest) => Promise<{ status: number }>;

export function resolveVapidSubject(allowedOrigins: readonly string[]): string {
  for (const entry of allowedOrigins) {
    const parsed = URL.parse(entry);
    if (
      parsed &&
      parsed.protocol === 'https:' &&
      parsed.hostname &&
      !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
      return parsed.origin;
    }
  }
  return 'mailto:hub@example.com';
}

function truncateTitle(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= PUSH_TITLE_MAX) return trimmed;
  return `${trimmed.slice(0, PUSH_TITLE_MAX - 1).trimEnd()}…`;
}

function normalizePushLink(link: string | null | undefined): string {
  if (!link) return '/chat';
  const trimmed = link.trim();
  if (
    !trimmed ||
    trimmed.length > PUSH_LINK_MAX ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    /[\0\r\n\\]/.test(trimmed)
  ) {
    return '/chat';
  }
  return trimmed;
}

export function createPush({
  db,
  role = 'standalone',
  subject = 'mailto:hub@example.com',
  fetch: fetchFn = fetch,
  sendRequest,
  log,
  now = Date.now,
}: {
  db: Db;
  role?: NodeRole;
  subject?: string;
  fetch?: typeof fetch;
  sendRequest?: PushSendTransport;
  log?: Pick<FastifyBaseLogger, 'warn'>;
  now?: () => number;
}) {
  const inFlight = new Set<Promise<void>>();
  let closed = false;

  function getOrCreateVapidKeys(): { publicKey: string; privateKey: string } {
    const existing = db.select().from(pushVapid).where(eq(pushVapid.id, 1)).get();
    if (existing) {
      return { publicKey: existing.publicKey, privateKey: existing.privateKey };
    }
    const generated = generateVAPIDKeys();
    db.insert(pushVapid)
      .values({
        id: 1,
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        createdAt: new Date(now()),
      })
      .onConflictDoNothing({ target: pushVapid.id })
      .run();
    const stored = db.select().from(pushVapid).where(eq(pushVapid.id, 1)).get();
    if (!stored) throw new Error('Failed to persist VAPID keys');
    return { publicKey: stored.publicKey, privateKey: stored.privateKey };
  }

  function getPublicKey(): string {
    return getOrCreateVapidKeys().publicKey;
  }

  function isSubscribed(deviceId: number, endpoint?: string): boolean {
    const condition = endpoint
      ? and(eq(pushSubscriptions.deviceId, deviceId), eq(pushSubscriptions.endpoint, endpoint))
      : eq(pushSubscriptions.deviceId, deviceId);
    const row = db.select({ id: pushSubscriptions.id }).from(pushSubscriptions).where(condition).limit(1).get();
    return Boolean(row);
  }

  function subscribe(deviceId: number, input: PushSubscriptionInput): void {
    db.delete(pushSubscriptions)
      .where(or(eq(pushSubscriptions.deviceId, deviceId), eq(pushSubscriptions.endpoint, input.endpoint)))
      .run();
    db.insert(pushSubscriptions)
      .values({
        deviceId,
        endpoint: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        createdAt: new Date(now()),
      })
      .run();
  }

  function unsubscribe(deviceId: number, endpoint?: string): void {
    const condition = endpoint
      ? and(eq(pushSubscriptions.deviceId, deviceId), eq(pushSubscriptions.endpoint, endpoint))
      : eq(pushSubscriptions.deviceId, deviceId);
    db.delete(pushSubscriptions).where(condition).run();
  }

  async function deliver(
    row: { endpoint: string; p256dh: string; auth: string },
    body: string,
    vapid: { publicKey: string; privateKey: string },
  ): Promise<void> {
    try {
      const details = generateRequestDetails(
        { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
        body,
        { vapidDetails: { subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey } },
      );
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(details.headers)) {
        // Fetch computes Content-Length from the body and rejects or warns on numeric/manual mismatches.
        if (key.toLowerCase() === 'content-length') continue;
        headers[key] = ''.concat(value);
      }
      const response = sendRequest
        ? await sendRequest({
            endpoint: details.endpoint,
            method: details.method,
            headers,
            body: details.body,
          })
        : await fetchFn(details.endpoint, {
            method: details.method,
            headers,
            body: details.body ? new Uint8Array(details.body) : undefined,
          });

      if (response.status === 404 || response.status === 410) {
        if (!closed) {
          db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, row.endpoint)).run();
        }
        return;
      }
      if (response.status < 200 || response.status >= 300) {
        log?.warn({ statusCode: response.status }, 'Push delivery failed');
      }
    } catch {
      log?.warn('Push delivery failed');
    }
  }

  function notify(payload: { title: string; url?: string | null }): void {
    // Only the node that owns the inbox/confirmations sends push notifications; a secondary holds a replica.
    if (closed || role === 'secondary') return;
    const title = truncateTitle(payload.title);
    if (!title) return;
    const rows = db
      .select({
        endpoint: pushSubscriptions.endpoint,
        p256dh: pushSubscriptions.p256dh,
        auth: pushSubscriptions.auth,
      })
      .from(pushSubscriptions)
      .all();
    if (rows.length === 0) return;

    const vapid = getOrCreateVapidKeys();
    const url = normalizePushLink(payload.url);
    const body = JSON.stringify({ title, url });

    for (const row of rows) {
      const task = deliver(row, body, vapid).finally(() => {
        inFlight.delete(task);
      });
      inFlight.add(task);
    }
  }

  async function flush(): Promise<void> {
    while (inFlight.size > 0) {
      await Promise.allSettled(inFlight);
    }
  }

  function close(): void {
    closed = true;
  }

  return {
    getPublicKey,
    isSubscribed,
    subscribe,
    unsubscribe,
    notify,
    flush,
    close,
  };
}

export type PushService = ReturnType<typeof createPush>;

export function createPushRouter(push: PushService) {
  const pushProcedure = ownerProcedure.use(({ ctx, next }) => {
    if (ctx.agentRequest) throw new TRPCError({ code: 'FORBIDDEN', message: 'An agent cannot access push settings' });
    return next();
  });

  return router({
    publicKey: pushProcedure.meta({ pageOnly: true }).query(() => ({ publicKey: push.getPublicKey() })),
    status: pushProcedure
      .meta({ pageOnly: true })
      .input(z.object({ endpoint: z.string().max(PUSH_ENDPOINT_MAX).optional() }).optional())
      .query(({ ctx, input }) =>
        ctx.client.kind === 'device'
          ? { device: true, subscribed: push.isSubscribed(ctx.client.deviceId, input?.endpoint) }
          : { device: false, subscribed: false },
      ),
    subscribe: pushProcedure
      .meta({
        label: 'Attiva notifiche push',
        description: 'Register a Web Push subscription for the calling device',
        pageOnly: true,
      })
      .input(pushSubscriptionInputSchema)
      .mutation(({ ctx, input }) => {
        if (ctx.client.kind !== 'device') {
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Push subscriptions require a paired device' });
        }
        push.subscribe(ctx.client.deviceId, input);
        return { ok: true };
      }),
    unsubscribe: pushProcedure
      .meta({
        label: 'Disattiva notifiche push',
        description: 'Remove the Web Push subscription for the calling device',
        pageOnly: true,
      })
      .input(z.object({ endpoint: z.string().max(PUSH_ENDPOINT_MAX).optional() }).optional())
      .mutation(({ ctx, input }) => {
        if (ctx.client.kind !== 'device') {
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Push subscriptions require a paired device' });
        }
        push.unsubscribe(ctx.client.deviceId, input?.endpoint);
        return { ok: true };
      }),
  });
}
