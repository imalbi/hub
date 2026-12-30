import { useCallback, useRef, type RefObject } from 'react';

/**
 * Keeps a chat at its last message when the room for it shrinks (the phone prompt grows, the keyboard opens), unless
 * the owner has scrolled up. Returns the ref for the scroller, which also fills `scrollRef`.
 */
export function useStickToBottom(scrollRef: RefObject<HTMLDivElement | null>) {
  const stop = useRef<(() => void) | null>(null);
  return useCallback(
    (node: HTMLDivElement | null) => {
      stop.current?.();
      stop.current = null;
      scrollRef.current = node;
      if (!node) return;
      let atBottom = true;
      let last = node.scrollTop;
      const onScroll = () => {
        // Only a scroll up leaves the end. The event comes a frame late: the room may have shrunk since a scroll to the
        // last message, which would look like the owner had moved away.
        if (node.scrollHeight - node.scrollTop - node.clientHeight < 24) atBottom = true;
        else if (node.scrollTop < last) atBottom = false;
        last = node.scrollTop;
      };
      // Padding counts too: the content box is what is observed.
      const observer = new ResizeObserver(() => {
        if (atBottom) node.scrollTop = node.scrollHeight;
      });
      node.addEventListener('scroll', onScroll, { passive: true });
      observer.observe(node);
      stop.current = () => {
        node.removeEventListener('scroll', onScroll);
        observer.disconnect();
      };
    },
    [scrollRef],
  );
}
