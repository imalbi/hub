import { useNavigate } from '@tanstack/react-router';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { m } from '../paraglide/messages.js';
import { PageSurface } from './page-surface.tsx';

/** An address with no page, inside the desk frame. Returned, not thrown, where possible: a throw logs a console error. */
export function PageNotFound() {
  const navigate = useNavigate();
  return (
    <div data-fill className="col-span-12 flex h-full min-h-0 flex-col">
      <PageSurface>
        <div className="flex flex-1 items-center justify-center">
          <EmptyState
            scene="search"
            title={m.page_not_found()}
            action={{ label: m.page_not_found_action(), onAction: () => void navigate({ to: '/desk' }) }}
          />
        </div>
      </PageSurface>
    </div>
  );
}
