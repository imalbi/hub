import { CaretLeftIcon, CaretRightIcon } from '@phosphor-icons/react';
import { ButtonGroup } from '../../components/ui/button-group.tsx';
import { TabBarActions } from '../../shell/header-slot.tsx';
import { m } from '../../paraglide/messages.js';
import type { View } from './view-state.ts';
import { ActionButton } from '../../components/ui/action-button.tsx';
import { Button, IconButton } from '../../components/ui/button.tsx';

export type Controls = { view: View; onView: (view: View) => void; onNew: () => void };

/** Mese / Settimana / Agenda: the choice is remembered by the page. */
export function ViewSwitch({ view, onView }: Pick<Controls, 'view' | 'onView'>) {
  return (
    <ButtonGroup
      label={m.calendar_view()}
      collapseLabels={false}
      size="md"
      items={[
        { id: 'month', label: m.calendar_view_month(), active: view === 'month', onClick: () => onView('month') },
        { id: 'week', label: m.calendar_view_week(), active: view === 'week', onClick: () => onView('week') },
        { id: 'agenda', label: m.calendar_view_agenda(), active: view === 'agenda', onClick: () => onView('agenda') },
      ]}
    />
  );
}

export function NewEventButton({ onNew }: Pick<Controls, 'onNew'>) {
  return (
    <Button className="shrink-0" onClick={onNew}>
      {m.calendar_new()}
    </Button>
  );
}

/** Title, previous, next and Oggi on the left; the view switch and Nuovo evento on the right (Mese and Settimana), in the top island. */
export function NavHeader({
  title,
  previousLabel,
  nextLabel,
  onPrevious,
  onNext,
  onToday,
  controls,
}: {
  title: string;
  previousLabel: string;
  nextLabel: string;
  onPrevious: () => void;
  onNext: () => void;
  onToday: () => void;
  controls: Controls;
}) {
  // In the top island (owner, 2026-12-01): the grid gets the room the island reserves above every page.
  return (
    <TabBarActions>
      <div className="flex min-w-0 flex-1 items-center gap-sm pl-sm">
        <h2 className="text-title whitespace-nowrap">{title}</h2>
        <IconButton variant="outline" label={previousLabel} onClick={onPrevious}>
          <CaretLeftIcon className="size-icon-sm" aria-hidden />
        </IconButton>
        <IconButton variant="outline" label={nextLabel} onClick={onNext}>
          <CaretRightIcon className="size-icon-sm" aria-hidden />
        </IconButton>
        <ActionButton variant="outline" onClick={onToday}>
          {m.calendar_today()}
        </ActionButton>
        <div className="flex-1" />
        <ViewSwitch view={controls.view} onView={controls.onView} />
        <NewEventButton onNew={controls.onNew} />
      </div>
    </TabBarActions>
  );
}
