import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { Dialog } from '../components/ui/dialog.tsx';
import { formatPeerError } from '../lib/peer-error.ts';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { AnimatedItem, AnimatedRows } from '../components/animated-list.tsx';
import { ExtractionReview, extractionButton } from './extraction-review.tsx';

export function usePendingProposals() {
  const trpc = useTRPC();
  const cache = useQueryClient();
  const enabled = useQuery(trpc.assistant.state.queryOptions(undefined, { retry: false })).data?.enabled;
  const pending = useQuery(
    trpc.extraction.pending.queryOptions(undefined, {
      enabled: !!enabled,
      refetchInterval: 15_000,
      retry: false,
      meta: { inlineError: true },
    }),
  );
  useSubscription(
    trpc.confirmations.onPending.subscriptionOptions(undefined, {
      enabled: !!enabled,
      onData: () => {
        void cache.invalidateQueries({ queryKey: trpc.extraction.pending.queryKey() });
        void cache.invalidateQueries({ queryKey: trpc.extraction.reviews.queryKey() });
      },
    }),
  );
  return {
    pending: enabled ? (pending.data ?? []) : [],
    error: enabled && pending.isError,
    errorValue: enabled ? pending.error : null,
  };
}

/** Pending automatic proposals only; the deck opens the same review used by the dock. */
export function Extraction() {
  const { pending } = usePendingProposals();
  const [open, setOpen] = useState(false);
  const [ids, setIds] = useState<string[]>([]);
  return (
    <>
      {pending.length > 0 && (
        <button
          type="button"
          className={extractionButton}
          onClick={() => {
            setIds(pending.map((item) => item.review.id));
            setOpen(true);
          }}
        >
          {m.dock_proposals({ count: pending.length })}
        </button>
      )}
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={m.extraction_title()}
        closeLabel={m.extraction_close()}
        size="lg"
      >
        <FullProposalReviews ids={ids} />
      </Dialog>
    </>
  );
}

export function ProposalReviews({ compact = false }: { compact?: boolean }) {
  const trpc = useTRPC();
  const cache = useQueryClient();
  const { pending, error, errorValue } = usePendingProposals();
  const [all, setAll] = useState(false);
  const [ids, setIds] = useState<string[]>([]);
  function refresh() {
    void cache.invalidateQueries({ queryKey: trpc.extraction.pending.queryKey() });
  }
  const showBody = !compact || pending.length > 0 || error;
  return (
    <>
      {showBody && (
        <div className="flex min-w-0 flex-1 flex-col gap-xs">
          <AnimatedRows>
            {(compact ? pending.slice(0, 3) : pending).map((item) => (
              <AnimatedItem key={item.review.id}>
                <ExtractionReview
                  item={item}
                  replace={refresh}
                  refresh={refresh}
                  compact={compact}
                  onOpen={() => setIds([item.review.id])}
                />
              </AnimatedItem>
            ))}
          </AnimatedRows>
          {compact && (
            <div className="flex items-center justify-between gap-md text-caption text-muted-foreground">
              <span>{pending.length > 3 ? m.dock_more({ count: pending.length - 3 }) : ''}</span>
              <button
                type="button"
                className={extractionButton}
                onClick={() => {
                  setIds(pending.map((item) => item.review.id));
                  setAll(true);
                }}
              >
                {m.dock_all()}
              </button>
            </div>
          )}
          {error && <p role="alert">{formatPeerError(errorValue, m.pc_off(), m.extraction_error())}</p>}
        </div>
      )}
      <Dialog
        open={all || ids.length > 0}
        onOpenChange={(value) => {
          if (!value) {
            setAll(false);
            setIds([]);
          }
        }}
        title={m.extraction_title()}
        closeLabel={m.extraction_close()}
        size="lg"
      >
        <FullProposalReviews ids={ids} />
      </Dialog>
    </>
  );
}

function FullProposalReviews({ ids }: { ids: string[] }) {
  const trpc = useTRPC();
  const cache = useQueryClient();
  function refresh() {
    void cache.invalidateQueries({ queryKey: trpc.extraction.reviews.queryKey() });
    void cache.invalidateQueries({ queryKey: trpc.extraction.pending.queryKey() });
  }
  return (
    <div className="flex flex-col gap-sm">
      <button type="button" className={extractionButton} onClick={refresh}>
        {m.extraction_refresh()}
      </button>
      {ids.map((id) => (
        <ReviewedProposal key={id} id={id} refresh={refresh} />
      ))}
    </div>
  );
}

function ReviewedProposal({ id: initialId, refresh }: { id: string; refresh: () => void }) {
  const trpc = useTRPC();
  const [id, setId] = useState(initialId);
  // The source or the record can change elsewhere: reopening must show whether the review still holds.
  const reviews = useQuery(
    trpc.extraction.reviews.queryOptions({ ids: [id] }, { staleTime: 0, meta: { inlineError: true } }),
  );
  return (
    <>
      {reviews.data?.map((item) => (
        <ExtractionReview
          key={item.review.id}
          item={item}
          replace={(_old, next) => {
            setId(next);
            refresh();
          }}
          refresh={refresh}
        />
      ))}
      {reviews.isError && <p role="alert">{formatPeerError(reviews.error, m.pc_off(), m.extraction_error())}</p>}
    </>
  );
}
