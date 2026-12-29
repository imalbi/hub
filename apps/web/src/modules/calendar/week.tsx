import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { LoadingSkeleton } from '../../components/ui/loading-skeleton.tsx';
import { CalendarAside } from './calendar-aside.tsx';
import { addDays } from '../../lib/day.ts';
import { m } from '../../paraglide/messages.js';
import { useContributions } from './contributions.tsx';
import {
  monthOf,
  monthDays,
  dayTitle,
  entriesByDay,
  filterEntries,
  shortDay,
  weekdayName,
  weekDays,
  weekTitle,
  type DayEntry,
  type Show,
} from './days.ts';
import { occurrenceFields, useMoveFeedback } from './entry-actions.ts';
import { EntryCard, EntryCardBody, entryCardClass } from './entry-card.tsx';
import { NavHeader, type Controls } from './header.tsx';
import { peopleByEvent } from './participants.ts';
import { useEventActions, useEventPeople, useEvents } from './use-calendar.tsx';

// How far past the week "Poi:" looks, and how many items it names.
const THEN_DAYS = 30;
const THEN_ITEMS = 3;
const DRAG_THRESHOLD_PX = 6;
const SETTLE_MS = 280;

type DragState = {
  entry: DayEntry;
  sourceDay: string;
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
  x: number;
  y: number;
  overDay: string | null;
};

type SettleState = {
  entry: DayEntry;
  width: number;
  height: number;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  landed: boolean;
};

/** Pointer-based day-to-day drag for own events in the desk week view. */
function useWeekDrag(days: readonly string[]) {
  const actions = useEventActions();
  const { showMoved, showMoveError } = useMoveFeedback();
  const [drag, setDrag] = useState<DragState | null>(null);
  const [settle, setSettle] = useState<SettleState | null>(null);
  const suppressClickRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const settleTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
    };
  }, []);

  function startSettle(current: DragState, targetDay: string) {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const slot = document.querySelector(`section[data-day="${targetDay}"] [data-testid="calendar-drop-placeholder"]`);
    if (!(slot instanceof HTMLElement)) return;
    const rect = slot.getBoundingClientRect();
    setSettle({
      entry: current.entry,
      width: current.width,
      height: current.height,
      fromX: current.x,
      fromY: current.y,
      toX: rect.left,
      toY: rect.top,
      landed: false,
    });
    window.requestAnimationFrame(() => setSettle((prev) => (prev ? { ...prev, landed: true } : null)));
    if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = window.setTimeout(() => setSettle(null), SETTLE_MS);
  }

  function startDrag(entry: DayEntry, event: ReactPointerEvent<HTMLButtonElement>) {
    const own = entry.own;
    if (event.button !== 0 || !own) return;
    cleanupRef.current?.();
    const weekSet = new Set(days);
    const rect = event.currentTarget.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const offsetX = startX - rect.left;
    const offsetY = startY - rect.top;
    let current: DragState | null = null;

    const finish = () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      setDrag(null);
      if (suppressClickRef.current) window.setTimeout(() => (suppressClickRef.current = false), 0);
    };
    const onMove = (move: PointerEvent) => {
      if (!current && Math.hypot(move.clientX - startX, move.clientY - startY) < DRAG_THRESHOLD_PX) return;
      suppressClickRef.current = true;
      const target = document.elementFromPoint(move.clientX, move.clientY)?.closest('section[data-day]');
      const candidate = target?.getAttribute('data-day') ?? null;
      const overDay = candidate && weekSet.has(candidate) && candidate !== own.day ? candidate : null;
      current = {
        entry,
        sourceDay: own.day,
        width: rect.width,
        height: rect.height,
        offsetX,
        offsetY,
        x: move.clientX - offsetX,
        y: move.clientY - offsetY,
        overDay,
      };
      setDrag(current);
    };
    const onUp = () => {
      const done = current;
      const targetDay = done?.overDay ?? null;
      if (done && targetDay) {
        startSettle(done, targetDay);
        const save =
          // An occurrence already edited has its own row: moving that row keeps its participants.
          own.id.startsWith('series:') && own.seriesId && own.seriesDay
            ? actions.editOccurrence.mutateAsync({
                seriesId: own.seriesId,
                day: own.seriesDay,
                fields: occurrenceFields(own, targetDay),
              })
            : actions.update.mutateAsync({ id: own.id, title: own.title, day: targetDay });
        void save.then(() => showMoved(own, targetDay), showMoveError);
      }
      finish();
    };
    const onKey = (key: KeyboardEvent) => {
      if (key.key === 'Escape') finish();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('scroll', finish, true);
    window.addEventListener('keydown', onKey);
    cleanupRef.current = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('scroll', finish, true);
      window.removeEventListener('keydown', onKey);
    };
  }

  return { drag, settle, startDrag, suppressClick: () => suppressClickRef.current };
}

/** Calendario, Settimana: seven day columns with their items as cards, and the next few items after the week. */
export function WeekView({
  today,
  anchor,
  setAnchor,
  show,
  setShow,
  open,
  controls,
}: {
  today: string;
  anchor: string;
  setAnchor: (day: string) => void;
  show: Show;
  setShow: (show: Show) => void;
  open: (entry: DayEntry) => void;
  controls: Controls;
}) {
  const [mini, setMini] = useState(() => monthOf(anchor));
  // The small month follows the week shown, and still turns alone with its own arrows.
  function goTo(day: string) {
    setAnchor(day);
    setMini(monthOf(day));
  }
  const cells = monthDays(mini);
  const miniDays = monthOf(cells[35] ?? mini) === mini ? cells : cells.slice(0, 35);
  const days = weekDays(anchor);
  const last = days[6] ?? anchor;
  const first = days[0] ?? anchor;
  const miniStart = miniDays[0] ?? anchor;
  const miniEnd = miniDays.at(-1) ?? anchor;
  const thenEnd = addDays(last, THEN_DAYS);
  const range = {
    from: first < miniStart ? first : miniStart,
    to: thenEnd > miniEnd ? thenEnd : miniEnd,
  };
  const query = useEvents(range);
  const events = query.data ?? [];
  const eventPeople = useEventPeople(range);
  const byEvent = peopleByEvent(eventPeople.data);
  const { items, sources } = useContributions(range);
  const rawByDay = entriesByDay(events, items);
  const byDay = new Map(
    [...rawByDay].map(([day, list]) => [
      day,
      list.map((entry) =>
        entry.own && eventPeople.isSuccess ? { ...entry, people: byEvent.get(entry.own.id) ?? [] } : entry,
      ),
    ]),
  );
  const { drag, settle, startDrag, suppressClick } = useWeekDrag(days);
  // A study day slides along the plan every day, so it is not "next" in the sense of a date to look forward to.
  const then = [...byDay]
    .filter(([day]) => day > last && day <= thenEnd)
    .flatMap(([day, entries]) =>
      filterEntries(entries, show)
        .filter((entry) => entry.kind !== 'study')
        .map((entry) => ({ day, entry })),
    )
    .slice(0, THEN_ITEMS);
  return (
    <>
      <section aria-label={weekTitle(days)} className="flex min-h-0 min-w-0 flex-1 flex-col gap-sm">
        {sources}
        <NavHeader
          title={weekTitle(days)}
          previousLabel={m.calendar_week_previous()}
          nextLabel={m.calendar_week_next()}
          onPrevious={() => goTo(addDays(anchor, -7))}
          onNext={() => goTo(addDays(anchor, 7))}
          onToday={() => goTo(today)}
          controls={controls}
        />
        {query.isPending ? (
          <LoadingSkeleton label={m.tile_loading()} variant="list" rows={5} className="min-h-0 flex-1" />
        ) : (
          <div lang="it" className="grid min-h-0 flex-1 grid-cols-7 gap-xs">
            {days.map((day) => {
              const isOver = drag?.overDay === day;
              return (
                <section
                  key={day}
                  aria-label={dayTitle(day)}
                  data-day={day}
                  className={`flex min-h-0 min-w-0 flex-col gap-xs overflow-y-auto rounded-lg p-xs ${day === today ? 'bg-foreground/15' : 'bg-muted'} ${isOver ? 'outline-2 -outline-offset-2 outline-ring' : ''}`}
                >
                  <div className="flex items-baseline gap-xs border-b border-dashed border-border pb-xs">
                    <span className="text-caption text-muted-foreground">{weekdayName(day)}</span>
                    <span className="text-body font-medium tabular-nums">{Number(day.slice(8))}</span>
                  </div>
                  {filterEntries(byDay.get(day) ?? [], show).map((entry) => (
                    <EntryCard
                      key={entry.id}
                      entry={entry}
                      onOpen={open}
                      drag={{
                        isDragging: drag?.entry.id === entry.id,
                        onPointerDown: (event) => startDrag(entry, event),
                        suppressClick,
                      }}
                    />
                  ))}
                  {isOver && drag && (
                    <div
                      data-testid="calendar-drop-placeholder"
                      style={{ height: drag.height }}
                      className="flex shrink-0 items-center justify-center rounded-md border border-dashed border-muted-foreground text-caption text-muted-foreground tabular-nums"
                    >
                      {drag.entry.time ?? ''}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
        {drag && (
          <div
            aria-hidden="true"
            className={`${entryCardClass(drag.entry)} pointer-events-none fixed top-0 left-0 z-50 border border-foreground bg-muted shadow-lg`}
            style={{
              width: drag.width,
              height: drag.height,
              transform: `translate3d(${drag.x}px, ${drag.y}px, 0)`,
            }}
          >
            <EntryCardBody entry={drag.entry} />
          </div>
        )}
        {settle && (
          <div
            aria-hidden="true"
            data-testid="calendar-drag-settle"
            className={`${entryCardClass(settle.entry)} pointer-events-none fixed top-0 left-0 z-50 border border-foreground bg-muted shadow-lg`}
            style={{
              width: settle.width,
              height: settle.height,
              transform: `translate3d(${settle.landed ? settle.toX : settle.fromX}px, ${settle.landed ? settle.toY : settle.fromY}px, 0)`,
              transition: `transform ${SETTLE_MS}ms var(--ease-out)`,
            }}
          >
            <EntryCardBody entry={settle.entry} />
          </div>
        )}
        {then.length > 0 && (
          <p className="flex items-center gap-md text-caption text-muted-foreground">
            <span>{m.calendar_then()}</span>
            {then.map(({ day, entry }) => (
              <span key={entry.id}>{`${shortDay(day)}, ${entry.title}`}</span>
            ))}
          </p>
        )}
      </section>
      <CalendarAside
        today={today}
        selected={anchor}
        mini={mini}
        setMini={setMini}
        miniDays={miniDays}
        shown={new Map([...byDay].map(([day, entries]) => [day, filterEntries(entries, show)]))}
        show={show}
        setShow={setShow}
        onSelect={setAnchor}
        week
      />
    </>
  );
}
