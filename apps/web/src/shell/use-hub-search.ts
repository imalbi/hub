import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '../lib/trpc.ts';
import { moduleLabel } from '../settings/module-label.ts';

const MIN = 2;
const DELAY = 250;

/** `2026-11-08` as a result writes it. */
export const hubDay = (day: string | null) => day?.split('-').toReversed().join('/');

/** Hub's own search (`search.all`) for a field being typed in: the last answer stays while the next one is on its way. */
export function useHubSearch(query: string, { limit, enabled }: { limit: number; enabled: boolean }) {
  const trpc = useTRPC();
  const trimmed = query.trim();
  const [asked, setAsked] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setAsked(trimmed), trimmed.length < MIN ? 0 : DELAY);
    return () => window.clearTimeout(timer);
  }, [trimmed]);
  const answer = useQuery(
    trpc.search.all.queryOptions(
      { query: asked, limit },
      {
        enabled: enabled && asked.length >= MIN,
        retry: false,
        meta: { inlineError: true },
        trpc: { abortOnUnmount: true },
      },
    ),
  );
  const active = trimmed.length >= MIN;
  // Not `keepPreviousData`: it would bring back the answer of before the field was emptied.
  const [kept, setKept] = useState<typeof answer.data>();
  if (!active && kept) setKept(undefined);
  if (active && answer.data && answer.data !== kept) setKept(answer.data);
  const failed = active && answer.isError;
  const data = active && !failed ? (answer.data ?? kept) : undefined;

  return {
    active,
    failed,
    loading: active && !failed && !data,
    total: data?.total ?? 0,
    incomplete: data?.incomplete ?? false,
    rows: (data?.rows ?? [])
      .filter((row) => row.href.startsWith('/desk'))
      .map((row) => ({
        key: `${row.module}:${row.id}`,
        title: row.title,
        excerpt: row.excerpt,
        href: row.href,
        module: moduleLabel(row.module),
        date: hubDay(row.day),
      })),
    retry: () => void answer.refetch(),
  };
}
