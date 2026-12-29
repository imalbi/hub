import { useMutation } from '@tanstack/react-query';
import { SpeakerHighIcon } from '@phosphor-icons/react';
import { useSubscription } from '@trpc/tanstack-react-query';
import { useState } from 'react';
import { LevelRow } from '../../components/level-slider.tsx';
import { useNarrow } from '../../lib/use-narrow.ts';
import { DeviceRow } from '../../components/device-row.tsx';
import { RegistryButton } from '../../components/registry-button.tsx';
import { Slider } from '../../components/ui/slider.tsx';
import { useConnectionLost, useTRPC } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';
import { AudioLevelActions } from './level-actions.tsx';
import { OutputSwitch } from './output-switch.tsx';

/** The rows of the "Audio" panel in Sistema: output, volume, mute and microphone. Each row is a direct child of its list. */
export function AudioRows() {
  const trpc = useTRPC();
  const audio = useSubscription(trpc.audio.onState.subscriptionOptions());
  const stale = useConnectionLost();
  const narrow = useNarrow();
  const volume = useMutation(trpc.audio.setVolume.mutationOptions({ meta: { inlineError: true } }));
  const mute = useMutation(trpc.audio.toggleMute.mutationOptions({ meta: { inlineError: true } }));
  const micMute = useMutation(trpc.audio.toggleMicMute.mutationOptions({ meta: { inlineError: true } }));
  // The value under the thumb while dragging; one write on release, as the Luci slider does, so parallel wpctl calls
  // cannot land out of order and leave a value the user did not pick.
  const [draft, setDraft] = useState<number | null>(null);
  // Cancel an interrupted gesture so recovery shows the fresh reading, not an uncommitted draft.
  if ((audio.data?.volume === undefined || audio.data.volume === null) && draft !== null) setDraft(null);
  const shown =
    audio.data?.volume === undefined || audio.data.volume === null
      ? null
      : (draft ?? Math.round(audio.data.volume * 100));
  const commit = () => {
    if (draft !== null && shown !== null && !stale)
      volume.mutate({ value: draft / 100 }, { onSettled: () => setDraft(null) });
  };
  const loading = stale ? m.tile_unavailable() : m.tile_loading();
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-md">
        <span className="text-label">{m.audio_output_label()}</span>
        {/* A long output name ends with an ellipsis instead of pushing the switch out of the panel. */}
        <OutputSwitch className="max-md:max-w-full max-md:[&_button]:min-w-0 max-md:[&_button>span]:truncate" />
      </div>
      {narrow ? (
        <LevelRow
          label={m.audio_volume()}
          icon={SpeakerHighIcon}
          value={shown}
          disabled={!audio.data || stale}
          onCommit={(value) => volume.mutateAsync({ value: value / 100 })}
          actions={<AudioLevelActions mute />}
        />
      ) : (
        <div className="flex items-center gap-lg">
          {/* Touch height on the content, as the buttons give the other rows, so every row is the same height. */}
          <span className="flex min-h-touch w-label-col items-center text-label">{m.audio_volume()}</span>
          <Slider
            label={m.audio_volume()}
            min={0}
            max={100}
            step={1}
            value={shown ?? 0}
            format={(v) => (shown === null ? m.tile_unavailable() : `${v}%`)}
            disabled={!audio.data || stale || shown === null}
            onValueChange={([val]) => setDraft(val)}
            onValueCommit={commit}
            // The bubble's headroom floats over the row above, so the track lines up with the label and the value.
            className="-mt-xl -mb-xs flex-1"
          />
          <span className={`${shown === null ? 'shrink-0' : 'w-2xl'} text-right text-label tabular-nums`}>
            {shown === null ? m.tile_unavailable() : `${shown}%`}
          </span>
        </div>
      )}
      <DeviceRow
        label={m.tile_audio_output()}
        state={
          audio.data?.muted === null
            ? m.tile_unavailable()
            : audio.data
              ? audio.data.muted
                ? m.audio_output_off()
                : m.audio_output_on()
              : loading
        }
        stale={stale}
        pending={!audio.data && !stale}
      >
        <RegistryButton
          secondary
          label={m.audio_mute_action()}
          name={m.audio_mute()}
          pressed={audio.data?.muted ?? undefined}
          disabled={!audio.data || stale || audio.data.muted === null}
          action={() => mute.mutateAsync()}
        />
      </DeviceRow>
      <DeviceRow
        label={m.audio_microphone()}
        state={
          audio.data?.micMuted === null
            ? m.tile_unavailable()
            : audio.data
              ? audio.data.micMuted
                ? m.audio_muted()
                : m.audio_unmuted()
              : loading
        }
        stale={stale}
        pending={!audio.data && !stale}
      >
        <RegistryButton
          secondary
          label={m.audio_mute_action()}
          name={m.audio_mic_mute()}
          pressed={audio.data?.micMuted ?? undefined}
          disabled={!audio.data || stale || audio.data.micMuted === null}
          action={() => micMute.mutateAsync()}
        />
      </DeviceRow>
    </>
  );
}
