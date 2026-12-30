import { FadingLine } from '../../components/ui/fading-line.tsx';
import { useModuleOffline } from '../../lib/node-state.ts';
import { m } from '../../paraglide/messages.js';
import { Cover, Transport } from './controls.tsx';
import { useMedia } from './media-provider.tsx';

/** The desk's player pill at phone size, on every deck page while a player has a track (playing or paused). */
export function DeckPlayer({ embedded = false }: { embedded?: boolean }) {
  const media = useMedia();
  const offline = useModuleOffline('media');
  if (offline || !media.state?.title || media.state.status === 'Stopped') return null;
  return (
    <section
      aria-label={m.deck_player()}
      className={
        embedded
          ? 'flex min-w-0 items-center gap-sm border-t border-dashed border-border p-xs'
          : 'desk-glass flex min-w-0 items-center gap-sm rounded-full border py-xs pr-xs pl-xs'
      }
    >
      <Cover />
      <div className="min-w-0 flex-1">
        <p className="text-label">
          <FadingLine subject={media.state.title}>{media.state.title}</FadingLine>
        </p>
        <p className="text-caption text-muted-foreground">
          <FadingLine subject={media.state.artist ?? ''}>{media.state.artist ?? ''}</FadingLine>
        </p>
      </div>
      <Transport />
    </section>
  );
}
