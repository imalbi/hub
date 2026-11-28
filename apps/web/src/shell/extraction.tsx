import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { Dialog } from '../components/ui/dialog.tsx';
import { Input } from '../components/ui/input.tsx';
import { Select } from '../components/ui/select.tsx';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { ExtractionReview, extractionButton } from './extraction-review.tsx';

type Selection = { kind: 'mail' | 'note'; source: string; id: string; title: string };
export function Extraction() {
  const trpc = useTRPC();
  const enabled = useQuery(trpc.assistant.state.queryOptions(undefined, { retry: false })).data?.enabled;
  const [open, setOpen] = useState(false);
  return enabled ? (
    <>
      <button type="button" className={`${extractionButton} self-start`} onClick={() => setOpen(true)}>
        {m.extraction_title()}
      </button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={m.extraction_title()}
        description={m.extraction_hint()}
        closeLabel={m.extraction_close()}
        size="lg"
      >
        {open && <ExtractionBody />}
      </Dialog>
    </>
  ) : null;
}
function ExtractionBody() {
  const trpc = useTRPC();
  const cache = useQueryClient();
  const [kind, setKind] = useState<'mail' | 'note'>('mail');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Selection | null>(null);
  const [ids, setIds] = useState<string[]>([]);
  const [reading, setReading] = useState(false);
  const sources = useMutation(trpc.extraction.sources.mutationOptions());
  const preview = useMutation(
    trpc.extraction.preview.mutationOptions({ onSuccess: (data) => setIds(data.reviews.map((review) => review.id)) }),
  );
  const reviews = useQuery(trpc.extraction.reviews.queryOptions({ ids }, { enabled: ids.length > 0, retry: false }));
  const selection = selected && { kind: selected.kind, source: selected.source, id: selected.id };
  const source = useQuery(
    trpc.extraction.source.queryOptions(selection ?? { kind, source: 'notes', id: 'none' }, {
      enabled: !!selection && reading,
      retry: false,
    }),
  );
  useSubscription(
    trpc.confirmations.onPending.subscriptionOptions(undefined, {
      onData: () => {
        void cache.invalidateQueries({ queryKey: trpc.extraction.reviews.queryKey() });
      },
    }),
  );
  function replace(old: string, next: string) {
    setIds((current) => current.map((id) => (id === old ? next : id)));
  }
  return (
    <div className="flex min-w-0 flex-col gap-md">
      <Select
        label={m.extraction_source_kind()}
        value={kind}
        options={[
          { value: 'mail', label: m.extraction_mail() },
          { value: 'note', label: m.extraction_note() },
        ]}
        onValueChange={(value) => {
          setKind(value === 'note' ? 'note' : 'mail');
          setSelected(null);
          sources.reset();
          setIds([]);
        }}
      />
      <form
        className="flex flex-col gap-sm"
        onSubmit={(event) => {
          event.preventDefault();
          setSelected(null);
          setIds([]);
          setReading(false);
          sources.mutate({ kind, query });
        }}
      >
        <Input
          label={m.extraction_search()}
          value={query}
          onValueChange={setQuery}
          minLength={2}
          maxLength={100}
          required
        />
        <button className={extractionButton} disabled={sources.isPending}>
          {m.extraction_find()}
        </button>
      </form>
      {sources.data?.length === 0 && <output>{m.extraction_empty()}</output>}
      {sources.data?.map((item) => (
        <button
          type="button"
          className={`${extractionButton} text-left break-words`}
          aria-pressed={selected?.id === item.id}
          key={`${item.source}:${item.id}`}
          onClick={() => {
            setSelected({ ...item, kind });
            setIds([]);
            setReading(false);
          }}
        >
          {item.title}
        </button>
      ))}
      {selection && (
        <div className="flex flex-wrap gap-sm">
          <button
            type="button"
            className={extractionButton}
            disabled={preview.isPending}
            onClick={() => preview.mutate(selection)}
          >
            {m.extraction_preview()}
          </button>
          <button
            type="button"
            className={extractionButton}
            onClick={() => {
              setReading(true);
              if (reading) void source.refetch();
            }}
          >
            {m.extraction_read_source()}
          </button>
        </div>
      )}
      {reading && source.data && (
        <section aria-label={m.extraction_source()}>
          <h3>{source.data.title}</h3>
          <p className="text-caption break-words whitespace-pre-wrap">{source.data.text}</p>
        </section>
      )}
      {(sources.error || preview.error || reviews.error || source.error) && <p role="alert">{m.extraction_error()}</p>}
      {ids.length > 0 && (
        <button type="button" className={extractionButton} onClick={() => void reviews.refetch()}>
          {m.extraction_refresh()}
        </button>
      )}
      {reviews.data?.map((item) => (
        <ExtractionReview key={item.review.id} item={item} replace={replace} refresh={() => void reviews.refetch()} />
      ))}
    </div>
  );
}
