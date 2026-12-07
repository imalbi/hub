import { createFileRoute } from '@tanstack/react-router';
import { PcOffNote } from '../components/pc-off-note.tsx';
import { useModuleOffline } from '../lib/node-state.ts';
import { zoneSearch } from '../lib/zone-search.ts';
import { m } from '../paraglide/messages.js';
import { ZonePage } from '../shell/zone-page.tsx';

export const Route = createFileRoute('/desk/media')({ validateSearch: zoneSearch, component: Media });

function MediaTab() {
  if (useModuleOffline('media')) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <PcOffNote />
      </div>
    );
  }
  return (
    // The player lives in the dock (Media mode, plan 162 A.4); the catalog Music zone fills the page.
    <div className="flex min-h-0 flex-1 flex-col" />
  );
}

const own = [{ id: 'media', label: m.zone_media, component: MediaTab, fill: true, float: true, fallback: true }];

function Media() {
  return <ZonePage zone="media" own={own} />;
}
