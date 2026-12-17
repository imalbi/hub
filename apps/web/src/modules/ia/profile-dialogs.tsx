import { WarningIcon } from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';
import { ActionButton } from '../../components/ui/action-button.tsx';
import { ButtonGroup, type ButtonGroupItem } from '../../components/ui/button-group.tsx';
import { Dialog } from '../../components/ui/dialog.tsx';
import { Input } from '../../components/ui/input.tsx';
import { m } from '../../paraglide/messages.js';
import {
  CLOUD_PRESETS,
  DEFAULT_RPM,
  MAX_PROFILE_NAME_LENGTH,
  makeProfileId,
  nextPresetName,
  type CloudProfileDraft,
} from './profiles.ts';

type PresetChoice = 'nvidia' | 'groq' | 'gemini' | 'custom';

function defaultPreset(existing: readonly CloudProfileDraft[]): PresetChoice {
  for (const preset of CLOUD_PRESETS) {
    if (!existing.some((profile) => profile.id === preset.id)) {
      if (preset.id === 'nvidia' || preset.id === 'groq' || preset.id === 'gemini') return preset.id;
    }
  }
  return 'nvidia';
}

function presetUrl(choice: PresetChoice): string {
  return CLOUD_PRESETS.find((preset) => preset.id === choice)?.url ?? '';
}

function presetBaseName(choice: PresetChoice): string {
  return CLOUD_PRESETS.find((preset) => preset.id === choice)?.name ?? m.ia_cloud_add_empty();
}

export function ProfileNotice({ title, text, action }: { title: string; text: string; action?: ReactNode }) {
  return (
    <output className="flex items-start gap-sm rounded-md bg-surface p-md">
      <WarningIcon className="mt-3xs size-icon shrink-0 text-accent" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col gap-3xs">
        <p className="text-label text-foreground">{title}</p>
        <p className="text-caption text-muted-foreground">{text}</p>
      </div>
      {action}
    </output>
  );
}

export function AddProfileDialog({
  open,
  onOpenChange,
  existing,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existing: readonly CloudProfileDraft[];
  onConfirm: (profile: CloudProfileDraft) => Promise<void>;
}) {
  const initialChoice = defaultPreset(existing);
  const [choice, setChoice] = useState<PresetChoice>(initialChoice);
  const [name, setName] = useState(() => nextPresetName(presetBaseName(initialChoice), existing));
  const [customName, setCustomName] = useState(false);

  const trimmedName = name.trim();
  const nameError =
    trimmedName.length === 0
      ? m.ia_cloud_field_name_empty()
      : trimmedName.length > MAX_PROFILE_NAME_LENGTH
        ? m.ia_cloud_field_name_long()
        : undefined;

  const selectPreset = (next: PresetChoice) => {
    setChoice(next);
    if (!customName) {
      setName(nextPresetName(presetBaseName(next), existing));
    }
  };

  const presetItems: ButtonGroupItem[] = [
    ...CLOUD_PRESETS.map((preset) => ({
      id: preset.id,
      label: preset.name,
      active: choice === preset.id,
      onClick: () => {
        if (preset.id === 'nvidia' || preset.id === 'groq' || preset.id === 'gemini') {
          selectPreset(preset.id);
        }
      },
    })),
    {
      id: 'custom',
      label: m.ia_cloud_add_empty(),
      active: choice === 'custom',
      onClick: () => selectPreset('custom'),
    },
  ];

  const url = presetUrl(choice);

  async function submit() {
    if (nameError) return;
    const profile: CloudProfileDraft = {
      id: makeProfileId(trimmedName, existing),
      name: trimmedName,
      url,
      apiKey: undefined,
      model: '',
      perMinute: DEFAULT_RPM,
      reasoning: 'default',
    };
    await onConfirm(profile);
    onOpenChange(false);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="md"
      title={m.ia_cloud_add_title()}
      description={m.ia_cloud_add_description()}
      footer={
        <>
          <ActionButton variant="ghost" onClick={() => onOpenChange(false)}>
            {m.settings_cancel()}
          </ActionButton>
          <ActionButton variant="primary" disabled={Boolean(nameError)} action={submit} onError={() => {}}>
            {m.ia_cloud_add_confirm()}
          </ActionButton>
        </>
      }
    >
      <div className="flex flex-col gap-md">
        <ButtonGroup label={m.ia_cloud_add_provider()} items={presetItems} size="md" />
        <Input
          label={m.ia_cloud_field_name()}
          value={name}
          maxLength={MAX_PROFILE_NAME_LENGTH}
          hint={m.ia_cloud_field_name_hint()}
          error={nameError}
          onValueChange={(next) => {
            setCustomName(true);
            setName(next);
          }}
        />
        <p className="text-caption text-muted-foreground">
          {url ? m.ia_cloud_add_url_note({ url }) : m.ia_cloud_add_no_url_note()}
        </p>
      </div>
    </Dialog>
  );
}

export function DeleteProfileDialog({
  open,
  onOpenChange,
  profile,
  isActive,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profile: CloudProfileDraft | null;
  isActive: boolean;
  onConfirm: () => Promise<void>;
}) {
  if (!profile) return null;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title={m.ia_cloud_delete_title({ name: profile.name })}
      description={m.ia_cloud_delete_description({ name: profile.name })}
      footer={
        <>
          <ActionButton variant="ghost" onClick={() => onOpenChange(false)}>
            {m.settings_cancel()}
          </ActionButton>
          <ActionButton
            variant="destructive"
            action={async () => {
              await onConfirm();
              onOpenChange(false);
            }}
            onError={() => {}}
          >
            {m.ia_cloud_delete_confirm()}
          </ActionButton>
        </>
      }
    >
      {isActive ? (
        <ProfileNotice title={m.ia_cloud_delete_active_title()} text={m.ia_cloud_delete_active_text()} />
      ) : null}
    </Dialog>
  );
}
