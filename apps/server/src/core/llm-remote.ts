import { TRPCError } from '@trpc/server';
import type { NodeHub, NodeHubLog } from './node-hub.ts';
import { ollamaSystemOneUrl, ollamaUrl, strataModelsUrl, strataUrl } from './ollama.ts';

export const MAX_LLM_BODY_BYTES = 1 << 20;
export const LLM_PROBE_TIMEOUT_MS = 2_000;
export const OLLAMA_TAGS_URL = 'http://127.0.0.1:11434/api/tags';

/** Exact loopback LLM endpoints permitted over `/node/ws`, mapped to their safe log label. */
export const LLM_ALLOWLIST: ReadonlyMap<string, string> = new Map([
  [ollamaUrl, 'ollamaUrl'],
  [ollamaSystemOneUrl, 'ollamaSystemOneUrl'],
  [strataUrl, 'strataUrl'],
  [strataModelsUrl, 'strataModelsUrl'],
]);

/** Returns true when a JSON LLM request body asks for a streamed response. */
export function isStreamingLlmBody(body?: string): boolean {
  if (!body) return false;
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === 'object' && parsed !== null && 'stream' in parsed && parsed.stream === true;
  } catch {
    return false;
  }
}

export type LlmFetchValidation =
  | { ok: true; urlName: string; method: 'GET' | 'POST' }
  | { ok: false; code: 'FORBIDDEN' | 'BAD_REQUEST' | 'PAYLOAD_TOO_LARGE'; message: string };

/** Enforces the exact-URL, method, and 1 MiB body allowlist shared by primary and secondary. */
export function validateLlmFetchRequest(req: { url: string; method: string; body?: string }): LlmFetchValidation {
  const urlName = LLM_ALLOWLIST.get(req.url);
  if (!urlName) {
    return { ok: false, code: 'FORBIDDEN', message: 'LLM URL not allowed' };
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return { ok: false, code: 'BAD_REQUEST', message: 'LLM method not allowed' };
  }
  if (req.body !== undefined && Buffer.byteLength(req.body, 'utf8') > MAX_LLM_BODY_BYTES) {
    return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'LLM request body too large' };
  }
  return { ok: true, urlName, method: req.method };
}

/** Probes Strata or Ollama at secondary link start with a bounded timeout; never rejects. */
export async function probeLocalLlm(fetcher: typeof fetch = fetch, timeoutMs = LLM_PROBE_TIMEOUT_MS): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs).unref();

  try {
    return await Promise.any(
      [strataModelsUrl, OLLAMA_TAGS_URL].map(async (url) => {
        const res = await fetcher(url, { method: 'GET', signal: controller.signal });
        if (!res.ok) throw new Error(`Probe HTTP ${res.status}`);
        return true;
      }),
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function extractUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function extractContentType(
  headers: RequestInit['headers'] | undefined,
  request: Request | undefined,
): string | undefined {
  if (headers) {
    if (headers instanceof Headers) return headers.get('content-type') ?? undefined;
    if (Array.isArray(headers)) {
      for (const pair of headers) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[0].toLowerCase() === 'content-type') {
          return typeof pair[1] === 'string' ? pair[1] : undefined;
        }
      }
      return undefined;
    }
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === 'content-type' && typeof value === 'string') return value;
    }
    return undefined;
  }
  return request ? (request.headers.get('content-type') ?? undefined) : undefined;
}

async function extractTextBody(
  initBody: RequestInit['body'] | undefined,
  request: Request | undefined,
  method: string,
): Promise<string | undefined> {
  if (initBody !== undefined && initBody !== null) {
    if (typeof initBody === 'string') return initBody;
    if (initBody instanceof ArrayBuffer) return Buffer.from(initBody).toString('utf8');
    if (ArrayBuffer.isView(initBody)) {
      return Buffer.from(initBody.buffer, initBody.byteOffset, initBody.byteLength).toString('utf8');
    }
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'LLM body must be text' });
  }
  if (request && request.body !== null && method === 'POST') {
    return request.text();
  }
  return undefined;
}

/**
 * Wraps `fetch` on a primary node: allowlisted local LLM URLs cross `/node/ws` to a peer
 * advertising `local-llm`, while all other URLs pass through to `baseFetch` unchanged.
 */
export function createRemoteLlmFetch(
  nodeHub: Pick<NodeHub, 'llmFetch'>,
  baseFetch: typeof fetch = fetch,
  log?: Pick<NodeHubLog, 'info' | 'warn'>,
): typeof fetch {
  return async (input, init) => {
    const url = extractUrl(input);
    if (!LLM_ALLOWLIST.has(url)) {
      return baseFetch(input, init);
    }

    const request = input instanceof Request ? input : undefined;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const contentType = extractContentType(init?.headers, request);
    const body = await extractTextBody(init?.body, request, method);
    const validation = validateLlmFetchRequest({ url, method, body });
    if (!validation.ok) {
      throw new TRPCError({ code: validation.code, message: validation.message });
    }

    const signal = init?.signal ?? request?.signal;
    const startedAt = Date.now();
    if (!isStreamingLlmBody(body)) {
      const res = await nodeHub.llmFetch({
        url,
        method: validation.method,
        contentType,
        body,
        signal: signal ?? undefined,
      });
      const durationMs = Date.now() - startedAt;
      log?.info({ urlName: validation.urlName, status: res.status, durationMs }, 'Remote LLM fetch');

      return new Response(res.status === 204 || res.status === 304 ? null : res.body, {
        status: res.status,
        headers: res.contentType ? { 'content-type': res.contentType } : undefined,
      });
    }

    const streamAbort = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, streamAbort.signal]) : streamAbort.signal;
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let started = false;
    let closed = false;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
      cancel() {
        closed = true;
        streamAbort.abort();
      },
    });

    return new Promise<Response>((resolveResponse, rejectResponse) => {
      nodeHub
        .llmFetch({
          url,
          method: validation.method,
          contentType,
          body,
          signal: combinedSignal,
          onChunk: (chunk) => {
            if (closed) return;
            if (!started) {
              started = true;
              const durationMs = Date.now() - startedAt;
              log?.info({ urlName: validation.urlName, status: 200, durationMs, stream: true }, 'Remote LLM fetch');
              resolveResponse(
                new Response(stream, {
                  status: 200,
                  headers: { 'content-type': 'text/plain; charset=utf-8' },
                }),
              );
            }
            streamController?.enqueue(encoder.encode(chunk));
          },
        })
        .then(
          (res) => {
            const durationMs = Date.now() - startedAt;
            log?.info({ urlName: validation.urlName, status: res.status, durationMs }, 'Remote LLM fetch');
            if (started) {
              if (!closed) {
                if (res.body.length > 0) {
                  streamController?.enqueue(encoder.encode(res.body));
                }
                closed = true;
                streamController?.close();
              }
              return;
            }
            closed = true;
            streamController?.close();
            resolveResponse(
              new Response(res.status === 204 || res.status === 304 ? null : res.body, {
                status: res.status,
                headers: res.contentType ? { 'content-type': res.contentType } : undefined,
              }),
            );
          },
          (error: unknown) => {
            if (started) {
              if (!closed) {
                closed = true;
                streamController?.error(error);
              }
              return;
            }
            closed = true;
            streamController?.close();
            rejectResponse(error);
          },
        );
    });
  };
}
