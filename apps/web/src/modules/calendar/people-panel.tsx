import { Panel } from '../../components/panel.tsx';
import { EmptyState } from '../../components/ui/empty-state.tsx';
import { LoadingSkeleton } from '../../components/ui/loading-skeleton.tsx';
import { Switch } from '../../components/ui/switch.tsx';
import { m } from '../../paraglide/messages.js';
import type { CalendarPerson } from './days.ts';
import { useCalendarPeople } from './use-calendar.tsx';

type Flag = 'showCalendar' | 'showToday' | 'showDeck' | 'showOverview';
const flags: Array<[Flag, () => string]> = [
  ['showCalendar', m.calendar_people_calendar],
  ['showToday', m.calendar_people_today],
  ['showDeck', m.calendar_people_deck],
  ['showOverview', m.calendar_people_overview],
];

/** Impostazioni > Calendario > Persone: where each relative's calendar shows. Changes save at once. */
export function PeoplePanel() {
  const { people, update } = useCalendarPeople();
  return (
    <Panel title={m.calendar_people_title()} subtitle={m.calendar_people_caption()} className="max-w-dialog-md">
      {people.isPending ? (
        <LoadingSkeleton label={m.tile_loading()} rows={2} />
      ) : people.isError ? (
        <p className="text-body text-muted-foreground">{m.tile_unavailable()}</p>
      ) : people.data.length === 0 ? (
        <EmptyState scene="calendar" title={m.calendar_people_empty()} />
      ) : (
        <ul className="flex flex-col gap-md">
          {people.data.map((person: CalendarPerson) => (
            <li key={person.id} className="flex flex-col gap-sm rounded-md border border-border p-md">
              <div className="flex items-center gap-xs">
                <span
                  aria-hidden
                  className="size-xs rounded-full"
                  style={{ backgroundColor: `var(--${person.tint}, var(--accent))` }}
                />
                <h3 className="text-label">{person.name}</h3>
              </div>
              <fieldset className="grid min-w-0 grid-cols-2 gap-x-xl gap-y-sm">
                <legend className="sr-only">{person.name}</legend>
                {flags.map(([flag, label]) => (
                  <Switch
                    key={flag}
                    label={label()}
                    labelPosition="start"
                    className="w-full"
                    checked={person[flag]}
                    onCheckedChange={(on) => update.mutateAsync({ id: person.id, [flag]: on })}
                  />
                ))}
              </fieldset>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
