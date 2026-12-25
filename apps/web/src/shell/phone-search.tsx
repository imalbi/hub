import { useRef, useState } from 'react';
import { useRouter } from '@tanstack/react-router';
import { LoadingSkeleton } from '../components/ui/loading-skeleton.tsx';
import { SearchInput } from '../components/ui/search-input.tsx';
import { Sheet } from '../components/ui/sheet.tsx';
import { m } from '../paraglide/messages.js';
import { useHubSearch } from './use-hub-search.ts';

const LIMIT = 20;

/** Hub's search on the phone: a bottom sheet with the field above the results. */
export function PhoneSearch({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const router = useRouter();
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const search = useHubSearch(query, { limit: LIMIT, enabled: open });
  const note = 'py-md text-label text-muted-foreground';

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      side="bottom"
      ariaLabel={m.search_hub()}
      initialFocus={field}
      // As tall as a sheet may be (it has its own maximum), so the sheet does not jump while the results change.
      className="h-dvh"
      bar={
        <div className="pb-sm">
          <SearchInput
            ref={field}
            value={query}
            onValueChange={setQuery}
            shortcut={null}
            placeholder={m.search_placeholder()}
            aria-label={m.search_hub()}
            enterKeyHint="search"
          />
        </div>
      }
    >
      {!search.active ? (
        <p className={note}>{m.search_hint()}</p>
      ) : search.failed ? (
        <div className="flex items-center justify-between gap-md py-sm">
          <p role="alert" className="text-label text-muted-foreground">
            {m.search_failed()}
          </p>
          <button
            type="button"
            onClick={search.retry}
            className="min-h-touch cursor-pointer rounded-full bg-muted px-md text-label text-foreground focus-visible:outline focus-visible:outline-accent"
          >
            {m.search_retry()}
          </button>
        </div>
      ) : search.loading ? (
        <LoadingSkeleton label={m.search_loading()} variant="list" />
      ) : (
        <>
          {search.incomplete && <p className={note}>{m.search_incomplete()}</p>}
          {search.rows.length === 0 && !search.incomplete && <p className={note}>{m.search_empty()}</p>}
          <ul className="-mx-xs flex flex-col gap-2xs">
            {search.rows.map((row) => (
              <li key={row.key}>
                <button
                  type="button"
                  onClick={() => {
                    onOpenChange(false);
                    router.history.push(row.href);
                  }}
                  className="flex min-h-touch w-full cursor-pointer flex-col gap-2xs rounded-lg px-xs py-xs text-left transition-colors hover:bg-muted/60 focus-visible:outline focus-visible:outline-accent"
                >
                  <span className="line-clamp-2 text-body text-foreground">{row.title}</span>
                  {row.excerpt && row.excerpt !== row.title && (
                    <span className="line-clamp-2 text-label text-muted-foreground">{row.excerpt}</span>
                  )}
                  <span className="text-caption text-muted-foreground">
                    {[row.module, row.date].filter(Boolean).join(' · ')}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </Sheet>
  );
}
