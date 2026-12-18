import { createContext } from 'react';
import type { RecordSource } from './module-ui.ts';

import { useTRPCClient } from './trpc.ts';
import { m } from '../paraglide/messages.js';

export const RecordSourcesContext = createContext<RecordSource[]>([]);

/** The single stored Brief has a day identity, without pretending older generated rows are retained. */
export function useBriefRecordSource(): RecordSource {
  const client = useTRPCClient();
  async function get(id: string, signal?: AbortSignal) {
    const brief = await client.calendar.brief.latest.query(undefined, { signal });
    return brief?.status === 'ready' && brief.day === id
      ? { id, title: m.calendar_day_brief(), detail: id, href: `/desk/calendar?day=${encodeURIComponent(id)}` }
      : null;
  }
  return { id: 'brief', label: () => m.calendar_day_brief(), get, search: async () => ({ rows: [], total: 0 }) };
}
