// Hub original component; see UPSTREAM.md.
import { useEffect, useRef } from 'react';
import { ActionButton } from './action-button.tsx';

/**
 * Last row of a list that pages on scroll, rendered only while there is a next page (`useInfiniteQuery`'s `hasNextPage`).
 * In view, it asks for that page. A failed page (`isFetchNextPageError`) waits for a press, or it would retry in a loop.
 */
export function ListEnd({
  loading,
  failed,
  label,
  retryLabel,
  onLoadMore,
}: {
  loading: boolean;
  failed: boolean;
  label: string;
  retryLabel: string;
  onLoadMore: () => void;
}) {
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = sentinel.current;
    if (!element || loading || failed) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onLoadMore();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [loading, failed, onLoadMore]);
  return (
    <div ref={sentinel} className="flex items-center justify-center p-md text-body text-muted-foreground">
      {failed && !loading ? (
        <ActionButton size="md" variant="outline" label={retryLabel} onClick={onLoadMore} />
      ) : (
        label
      )}
    </div>
  );
}
