import { useMutation } from '@tanstack/react-query';
import { useSubscription } from '@trpc/tanstack-react-query';
import { useState } from 'react';
import { LevelSlider } from '../../components/level-slider.tsx';
import { useNarrow } from '../../lib/use-narrow.ts';
import { SpeakerHighIcon, SpeakerSlashIcon, MicrophoneIcon, MicrophoneSlashIcon } from '@phosphor-icons/react';
import { Tile } from '../../components/tile.tsx';
import { RegistryButton } from '../../components/registry-button.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import { Slider } from '../../components/ui/slider.tsx';
import { m } from '../../paraglide/messages.js';
import { useConnectionLost, useTRPC } from '../../lib/trpc.ts';
import { AudioLevelActions } from './level-actions.tsx';
import { OutputSwitch } from './output-switch.tsx';

export function AudioControlTile() {
  const trpc = useTRPC();
  const stale = useConnectionLost();
  const narrow = useNarrow();
  const audio = useSubscription(trpc.audio.onState.subscriptionOptions());
  const volume = useMutation(trpc.audio.setVolume.mutationOptions({ meta: { inlineError: true } }));
  const mute = useMutation(trpc.audio.toggleMute.mutationOptions({ meta: { inlineError: true } }));
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<number | null>(null);
  // Cancel an interrupted gesture so recovery shows the fresh reading, not an uncommitted draft.
  if ((audio.data?.volume === undefined || audio.data.volume === null) && draft !== null) setDraft(null);
  const shown =
    audio.data?.volume === undefined || audio.data.volume === null
      ? null
      : (draft ?? Math.round(audio.data.volume * 100));
  const disabled = !audio.data || stale;
  const output = audio.data?.current?.label ?? m.audio_output_none();
  const state = stale
    ? m.tile_unavailable()
    : !audio.data
      ? m.tile_loading()
      : audio.data.volume === null || audio.data.muted === null
        ? m.tile_unavailable()
        : audio.data.muted
          ? m.audio_output_off()
          : `${output} · ${Math.round(audio.data.volume * 100)}%`;

  return (
    <>
      <Tile
        icon={audio.data?.muted ? SpeakerSlashIcon : SpeakerHighIcon}
        label={m.audio_control()}
        state={state}
        disabled={disabled}
        stale={stale}
        onPress={() => setOpen(true)}
      />
      {/* The phone goes straight to the level, with the outputs and mute under it. */}
      <LevelSlider
        open={open && narrow}
        onClose={() => setOpen(false)}
        label={m.audio_volume()}
        icon={audio.data?.muted ? SpeakerSlashIcon : SpeakerHighIcon}
        value={shown}
        disabled={disabled}
        onCommit={(value) => volume.mutateAsync({ value: value / 100 })}
        actions={<AudioLevelActions mute />}
      />
      <Dialog
        open={open && !narrow}
        onOpenChange={setOpen}
        size="sm"
        title={audio.data?.current?.label ?? m.audio_control()}
        closeLabel={m.audio_close()}
      >
        <div className="flex flex-col gap-md">
          <OutputSwitch />
          <div className="flex items-center justify-between gap-md">
            <span>{m.audio_volume()}</span>
            <span className="tabular-nums">{shown === null ? m.tile_unavailable() : `${shown}%`}</span>
          </div>
          <Slider
            label={m.audio_volume()}
            min={0}
            max={100}
            step={1}
            value={shown ?? 0}
            format={(value) => (shown === null ? m.tile_unavailable() : `${value}%`)}
            disabled={disabled || shown === null}
            onValueChange={([value]) => setDraft(value)}
            onValueCommit={([value]) => {
              if (value !== undefined && shown !== null && !disabled)
                volume.mutate({ value: value / 100 }, { onSettled: () => setDraft(null) });
            }}
          />
          {volume.isError && (
            <p role="alert" className="text-caption text-danger">
              {m.tile_error()}
            </p>
          )}
          <RegistryButton
            secondary
            label={m.audio_mute_action()}
            name={m.audio_mute()}
            pressed={audio.data?.muted ?? undefined}
            disabled={disabled || audio.data?.muted === undefined || audio.data.muted === null}
            action={() => mute.mutateAsync()}
          />
        </div>
      </Dialog>
    </>
  );
}

export function MicMuteTile() {
  const trpc = useTRPC();
  const audio = useSubscription(trpc.audio.onState.subscriptionOptions());
  const mute = useMutation(trpc.audio.toggleMicMute.mutationOptions({ meta: { inlineError: true } }));
  const stale = useConnectionLost();
  return (
    <Tile
      icon={audio.data?.micMuted ? MicrophoneSlashIcon : MicrophoneIcon}
      label={m.audio_microphone()}
      state={
        audio.data?.micMuted === null
          ? m.tile_unavailable()
          : audio.data
            ? audio.data.micMuted
              ? m.audio_muted()
              : m.audio_unmuted()
            : m.tile_loading()
      }
      pending={mute.isPending}
      error={mute.isError}
      disabled={!audio.data || stale || audio.data.micMuted === null}
      stale={stale}
      onPress={() => mute.mutate()}
    />
  );
}
