import { createFileRoute } from '@tanstack/react-router';
import { useNarrow } from '../lib/use-narrow.ts';
import { PageSurface } from '../shell/page-surface.tsx';
import { PhoneToday } from '../shell/phone-today.tsx';
import { WidgetBoard } from '../shell/widget-board.tsx';

export const Route = createFileRoute('/desk/')({ component: Overview });

function Overview() {
  const narrow = useNarrow();
  return (
    <div data-fill className="col-span-12 flex h-full min-h-0 flex-col">
      {narrow ? (
        <PageSurface fill>
          <PhoneToday />
        </PageSurface>
      ) : (
        <WidgetBoard />
      )}
    </div>
  );
}
