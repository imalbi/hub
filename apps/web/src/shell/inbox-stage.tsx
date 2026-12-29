import { useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * The Inbox list and its thread, both mounted, sliding over each other: the list keeps its scroll and the layer out of
 * sight is inert. The owner of the state says when a change slides (`sliding`); a browser back must not.
 */
export function InboxStage({
  mode,
  writer,
  keepThread,
  sliding,
  onSlideEnd,
  list,
  renderThread,
}: {
  mode: 'panel' | 'desk-page' | 'phone';
  /** The writer whose thread is open, null for the list. */
  writer: string | null;
  /** False outside the Inbox tab: the last thread is dropped instead of waiting under the list. */
  keepThread: boolean;
  sliding: boolean;
  onSlideEnd: () => void;
  list: ReactNode;
  renderThread: (writer: string, active: boolean) => ReactNode;
}) {
  const showingThread = writer !== null;
  const [lastWriter, setLastWriter] = useState(writer);
  if (!keepThread && lastWriter !== null) setLastWriter(null);
  else if (writer !== null && writer !== lastWriter) setLastWriter(writer);

  const listRef = useRef<HTMLDivElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const seenWriterRef = useRef(writer);
  useEffect(() => {
    const previous = seenWriterRef.current;
    seenWriterRef.current = writer;
    if (previous === writer) return;
    // Opening moves the focus to the thread's first button, Back; going back returns it to the row it came from.
    if (writer === null)
      listRef.current
        ?.querySelector<HTMLButtonElement>(`[data-inbox-open="${CSS.escape(previous ?? '')}"]`)
        ?.focus({ preventScroll: true });
    else if (sliding) threadRef.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [writer, sliding]);

  return (
    <div
      data-inbox-stage
      data-inbox-mode={mode}
      data-sliding={sliding ? 'true' : undefined}
      onTransitionEnd={(event) => {
        if (event.propertyName === 'transform' && event.target === threadRef.current) onSlideEnd();
      }}
      className="inbox-stage"
    >
      <div
        ref={listRef}
        data-inbox-layer="list"
        data-state={showingThread ? 'under' : 'shown'}
        inert={showingThread}
        className="inbox-layer"
      >
        {list}
      </div>
      <div
        ref={threadRef}
        data-inbox-layer="thread"
        data-state={showingThread ? 'shown' : 'over'}
        inert={!showingThread}
        className="inbox-layer"
      >
        {lastWriter !== null && renderThread(lastWriter, showingThread)}
      </div>
    </div>
  );
}
