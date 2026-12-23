import { useQuery } from '@tanstack/react-query';
import { m } from '../../paraglide/messages.js';
import { useTRPC } from '../../lib/trpc.ts';

export function ServerStatus() {
  const trpc = useTRPC();
  // Uptime changes on the server with no push or poll.
  const health = useQuery(trpc.health.queryOptions(undefined, { staleTime: 0, meta: { inlineError: true } }));

  if (health.data) return m.server_up({ seconds: health.data.uptime });
  if (health.error) return m.server_unreachable();
  return m.server_connecting();
}
