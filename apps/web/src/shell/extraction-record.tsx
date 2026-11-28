import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Dialog } from '../components/ui/dialog.tsx';
import { useTRPC } from '../lib/trpc.ts';
import { useEvents } from '../modules/calendar/use-calendar.tsx';
import { m } from '../paraglide/messages.js';

type Reference = { source: string; id: string; kind?: 'mail' | 'note' };
// Read the live module APIs on opening; a persisted extraction result alone never proves a record still exists.
export function ExtractionRecord({ reference, day }: { reference: Reference; day?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <a
        href={`#record-${encodeURIComponent(reference.id)}`}
        className="text-caption underline"
        onClick={(event) => {
          event.preventDefault();
          setOpen(true);
        }}
      >
        {m.extraction_record()}
      </a>
      <Dialog open={open} onOpenChange={setOpen} title={m.extraction_record()} closeLabel={m.extraction_close()}>
        {open &&
          (reference.source === 'calendar' ? (
            <CalendarRecord id={reference.id} day={day ?? ''} />
          ) : (
            <SourceRecord reference={reference} />
          ))}
      </Dialog>
    </>
  );
}
function CalendarRecord({ id, day }: { id: string; day: string }) {
  const events = useEvents({ from: day, to: day });
  const event = events.data?.find((item) => item.id === id);
  return event ? (
    <p className="whitespace-pre-wrap">
      {event.title} · {event.day} · {event.start} · {event.end}
    </p>
  ) : (
    <output>{events.isPending ? m.extraction_loading() : m.extraction_missing()}</output>
  );
}
function SourceRecord({ reference }: { reference: Reference }) {
  const trpc = useTRPC();
  const record = useQuery(
    trpc.extraction.source.queryOptions(
      { source: reference.source, id: reference.id, kind: reference.kind ?? 'note' },
      { retry: false, staleTime: 0 },
    ),
  );
  return record.data ? (
    <p className="break-words whitespace-pre-wrap">{record.data.text}</p>
  ) : (
    <output>{record.isPending ? m.extraction_loading() : m.extraction_missing()}</output>
  );
}
