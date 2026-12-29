import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useContext } from 'react';
import { RecordSourcesContext } from '../../lib/record-sources.ts';
import type { Note } from './days.ts';

export function useAboutHref(about: Note['about']) {
  const source = useContext(RecordSourcesContext).find((item) => item.id === about?.source);
  const record = useQuery({
    queryKey: ['note-record', about?.source, about?.id],
    queryFn: ({ signal }) => (about && source?.get ? source.get(about.id, signal) : Promise.resolve(null)),
    enabled: !!about && !!source?.get,
    retry: false,
  });
  const resolved = source?.get ? record.data?.href : undefined;
  const href = resolved?.startsWith('/desk/') || resolved === '/desk' ? resolved : undefined;
  return { href, title: record.data?.title ?? about?.title };
}

export function AboutLink({ about }: { about: NonNullable<Note['about']> }) {
  const router = useRouter();
  const { href, title } = useAboutHref(about);
  return href ? (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault();
        router.history.push(href);
      }}
      className="text-caption text-muted-foreground underline"
    >
      {title}
    </a>
  ) : (
    <span className="text-caption text-muted-foreground">{title}</span>
  );
}
