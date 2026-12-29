import { useMutation } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { HeadphonesIcon, SpeakerHifiIcon, SpeakerSlashIcon, type Icon } from '@phosphor-icons/react';
import { IconButton } from '../../components/ui/button.tsx';
import { useConnectionLost, useTRPC } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';

interface RoundProps {
  icon: Icon;
  caption: string;
  name?: string;
  pressed: boolean | undefined;
  disabled: boolean;
  onPress: () => void;
}

/** A round switch under the level pill, as iOS puts Night Shift under brightness. */
function Round({ icon: RoundIcon, caption, name = caption, pressed, disabled, onPress }: RoundProps) {
  return (
    <div className="flex w-4xl flex-col items-center gap-xs">
      <IconButton
        label={name}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={onPress}
        className={`size-3xl! rounded-full! ${pressed ? 'bg-foreground! text-background!' : 'bg-muted! text-foreground!'}`}
      >
        <RoundIcon className="size-icon-lg" weight={pressed ? 'fill' : 'regular'} aria-hidden="true" />
      </IconButton>
      <span className="max-w-full truncate text-caption">{caption}</span>
    </div>
  );
}

/** The output choice (and, for the PC volume, mute) under the full screen volume. */
export function AudioLevelActions({ mute = false }: { mute?: boolean }) {
  const trpc = useTRPC();
  const audio = useSubscription(trpc.audio.onState.subscriptionOptions());
  const setOutput = useMutation(trpc.audio.setOutput.mutationOptions({ meta: { inlineError: true } }));
  const toggle = useMutation(trpc.audio.toggleMute.mutationOptions({ meta: { inlineError: true } }));
  const stale = useConnectionLost();
  const current = audio.data?.current?.label;
  const muted = audio.data?.muted ?? undefined;
  return (
    <div className="flex flex-col items-center gap-xs">
      <div className="flex justify-center gap-md">
        <div role="toolbar" aria-label={m.audio_outputs()} className="flex gap-md">
          {audio.data?.outputs.map((output) => (
            <Round
              key={output.label}
              // Labels are the owner's words: only headphones are told apart from speakers.
              icon={/cuffi|head/i.test(output.label) ? HeadphonesIcon : SpeakerHifiIcon}
              caption={output.label}
              pressed={output.label === current}
              disabled={!output.available || stale || setOutput.isPending}
              onPress={() => {
                if (output.label !== current) setOutput.mutate({ label: output.label });
              }}
            />
          ))}
        </div>
        {mute && (
          <Round
            icon={SpeakerSlashIcon}
            caption={m.audio_mute_action()}
            name={m.audio_mute()}
            pressed={muted}
            disabled={stale || muted === undefined || toggle.isPending}
            onPress={() => toggle.mutate()}
          />
        )}
      </div>
      {(setOutput.isError || toggle.isError) && (
        <p role="alert" className="text-caption text-danger">
          {m.tile_error()}
        </p>
      )}
    </div>
  );
}
