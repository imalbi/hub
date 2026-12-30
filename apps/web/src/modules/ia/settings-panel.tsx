import { CheckIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { fieldIssues } from '../../lib/peer-error.ts';
import { issueCopy } from '../../settings/field-copy.ts';
import { formatIssue } from '../../settings/issue-text.ts';
import { Panel } from '../../components/panel.tsx';
import { ActionButton } from '../../components/ui/action-button.tsx';
import { Badge } from '../../components/ui/badge.tsx';
import { EmptyState } from '../../components/ui/empty-state.tsx';
import { Input } from '../../components/ui/input.tsx';
import { Bone, LoadingSkeleton } from '../../components/ui/loading-skeleton.tsx';
import { Select } from '../../components/ui/select.tsx';
import { StepperInput } from '../../components/ui/stepper-input.tsx';
import { createDraftStore, useDraft } from '../../lib/drafts.ts';
import { useTRPC } from '../../lib/trpc.ts';
import { m } from '../../paraglide/messages.js';
import { FieldShell } from '../../settings/field-shell.tsx';
import { SecretField } from '../../settings/secret-field.tsx';
import { AddProfileDialog, DeleteProfileDialog, ProfileNotice } from './profile-dialogs.tsx';
import {
  MAX_CLOUD_PROFILES,
  MAX_PROFILE_NAME_LENGTH,
  MAX_RPM,
  MIN_RPM,
  REASONING_VALUES,
  hasLocalErrors,
  hasProfileErrors,
  isLocalDirty,
  isProfileComplete,
  isProfileDirty,
  localDraftFromConfig,
  missingProfileParts,
  parseIaConfig,
  pickFallbackProfile,
  serializeIaConfig,
  validateLocal,
  validateProfile,
  type CloudConfigValue,
  type CloudProfileDraft,
  type CloudReasoning,
  type IaConfigValue,
  type LocalDraft,
  type SecretValue,
} from './profiles.ts';

function toSecretValue(value: unknown): SecretValue {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null && !Array.isArray(value) && 'set' in value && value.set === true) {
    return { set: true };
  }
  return undefined;
}

function parseReasoningValue(value: string): CloudReasoning | null {
  for (const candidate of REASONING_VALUES) {
    if (value === candidate) return candidate;
  }
  return null;
}

function reasoningLabel(value: CloudReasoning): string {
  switch (value) {
    case 'default':
      return m.ia_cloud_reasoning_default();
    case 'none':
      return m.ia_cloud_reasoning_none();
    case 'low':
      return m.ia_cloud_reasoning_low();
    case 'medium':
      return m.ia_cloud_reasoning_medium();
    case 'high':
      return m.ia_cloud_reasoning_high();
  }
}

function missingPartsText(profile: CloudProfileDraft): string {
  const missing = missingProfileParts(profile);
  const hasKey = !missing.includes('apiKey');
  const hasModel = !missing.includes('model');
  const hasUrl = !missing.includes('url');
  if (!hasKey && !hasModel && hasUrl) return m.ia_cloud_missing_key_model();
  if (!hasKey && hasModel && hasUrl) return m.ia_cloud_missing_key();
  if (hasKey && !hasModel && hasUrl) return m.ia_cloud_missing_model();
  if (hasKey && hasModel && !hasUrl) return m.ia_cloud_missing_url();
  return m.ia_cloud_missing_generic();
}

function profileNameErrorText(error: 'empty' | 'too_long' | undefined): string | undefined {
  if (error === 'empty') return m.ia_cloud_field_name_empty();
  if (error === 'too_long') return m.ia_cloud_field_name_long();
  return undefined;
}

function profileUrlErrorText(error: 'https' | 'invalid' | undefined): string | undefined {
  if (error === 'https') return m.ia_cloud_field_url_https();
  if (error === 'invalid') return m.ia_cloud_field_url_invalid();
  return undefined;
}

// A kept draft counts only while the server still holds what it was made from: a change there wins, as it always has.
const localDrafts = createDraftStore<{ base: string; value: LocalDraft } | null>();
// Never the key: a typed one lives in the panel and goes with it.
const profileDrafts = createDraftStore<{ base: string; value: CloudProfileDraft } | null>();

type IaStatusData = {
  lanes: { local: boolean; cloud: boolean };
  cloud: { windowCount: number; perMinute: number; pausedUntil: number | null };
};

function StatusPanel({
  config,
  status,
  statusPending,
  statusError,
}: {
  config: IaConfigValue;
  status: IaStatusData | undefined;
  statusPending: boolean;
  statusError: boolean;
}) {
  const activeProfile = config.cloud.profiles.find((profile) => profile.id === config.cloud.active) ?? null;
  const activeReady = Boolean(activeProfile && isProfileComplete(activeProfile));
  const paused = status?.cloud.pausedUntil !== null && status?.cloud.pausedUntil !== undefined;

  let cloudDetail: string;
  if (config.cloud.profiles.length === 0) {
    cloudDetail = m.ia_status_no_profiles();
  } else if (!activeProfile) {
    cloudDetail = m.ia_status_no_active();
  } else if (!activeReady) {
    cloudDetail = m.ia_status_profile_incomplete({ name: activeProfile.name });
  } else {
    cloudDetail = m.ia_status_profile_ready({
      name: activeProfile.name,
      used: String(status?.cloud.windowCount ?? 0),
      limit: String(status?.cloud.perMinute ?? activeProfile.perMinute),
    });
  }

  return (
    <Panel title={m.ia_status_title()} subtitle={m.ia_privacy_note()}>
      {statusPending ? (
        <output
          aria-label={m.tile_loading()}
          className="grid max-w-dialog-lg grid-cols-1 gap-sm motion-safe:animate-loading-in sm:grid-cols-2"
        >
          <div className="flex flex-col gap-2xs rounded-md border border-border p-md">
            <span className="text-label text-muted-foreground">{m.ia_status_local()}</span>
            <span aria-hidden="true" className="flex h-lh items-center text-body">
              <Bone className="h-md w-2xl rounded-sm" />
            </span>
          </div>
          <div className="flex flex-col gap-2xs rounded-md border border-border p-md">
            <span className="text-label text-muted-foreground">{m.ia_status_cloud()}</span>
            <span className="flex min-w-0 flex-col gap-2xs text-body">
              <span>{activeReady ? m.ia_status_on() : m.ia_status_off()}</span>
              <span aria-hidden="true" className="flex h-lh items-center text-label">
                <Bone className="h-sm w-3xl rounded-sm" />
              </span>
            </span>
          </div>
        </output>
      ) : statusError ? (
        <p className="text-body text-muted-foreground">{m.tile_unavailable()}</p>
      ) : (
        <dl className="grid max-w-dialog-lg grid-cols-1 gap-sm sm:grid-cols-2">
          <div className="flex flex-col gap-2xs rounded-md border border-border p-md">
            <dt className="text-label text-muted-foreground">{m.ia_status_local()}</dt>
            <dd className="text-body">{status?.lanes.local ? m.ia_status_on() : m.ia_status_off()}</dd>
          </div>
          <div className="flex flex-col gap-2xs rounded-md border border-border p-md">
            <dt className="text-label text-muted-foreground">{m.ia_status_cloud()}</dt>
            <dd className="flex min-w-0 flex-col gap-2xs text-body">
              <span>{activeReady ? m.ia_status_on() : m.ia_status_off()}</span>
              <span className="truncate text-label text-muted-foreground tabular-nums" title={cloudDetail}>
                {cloudDetail}
              </span>
              {paused && <span className="text-label text-danger">{m.ia_status_paused()}</span>}
            </dd>
          </div>
        </dl>
      )}
    </Panel>
  );
}

function LocalEnginePanel({
  config,
  onSaveValue,
}: {
  config: IaConfigValue;
  onSaveValue: (value: Record<string, unknown>) => Promise<string | null>;
}) {
  const localKey = JSON.stringify({
    model: config.model,
    numCtx: config.numCtx,
    parallel: config.parallel,
  });
  const kept = useDraft(localDrafts, 'local', null);
  const draft = kept.value?.base === localKey ? kept.value.value : localDraftFromConfig(config);
  const [saveError, setSaveError] = useState<string | null>(null);
  const edit = (patch: Partial<LocalDraft>) => {
    setSaveError(null);
    kept.set({ base: localKey, value: { ...draft, ...patch } });
  };

  const errors = validateLocal(draft);
  const invalid = hasLocalErrors(errors);
  const dirty = isLocalDirty(config, draft);

  async function submitLocal() {
    if (invalid) return;
    const error = await onSaveValue(serializeIaConfig(config, { local: draft }));
    setSaveError(error);
    if (error) throw new Error(error);
    kept.clear();
  }

  return (
    <Panel title={m.ia_local_title()}>
      <div className="flex flex-col gap-md">
        <Input
          label={m.ia_local_model()}
          hint={m.ia_local_model_hint()}
          error={errors.model === 'empty' ? m.ia_local_model_empty() : undefined}
          value={draft.model}
          onValueChange={(next) => edit({ model: next })}
        />
        <Input
          label={m.ia_local_ctx()}
          hint={m.ia_local_ctx_hint()}
          error={errors.numCtx === 'invalid' ? m.ia_local_ctx_invalid() : undefined}
          inputMode="numeric"
          value={draft.numCtx}
          onValueChange={(next) => edit({ numCtx: next })}
        />
        <Input
          label={m.ia_local_parallel()}
          hint={m.ia_local_parallel_hint()}
          error={errors.parallel === 'invalid' ? m.ia_local_parallel_invalid() : undefined}
          inputMode="numeric"
          value={draft.parallel}
          onValueChange={(next) => edit({ parallel: next })}
        />
        {saveError && (
          <p role="alert" className="text-caption text-danger">
            {saveError}
          </p>
        )}
        {(dirty || invalid) && (
          <div className="flex items-center justify-end gap-sm">
            <ActionButton
              variant="ghost"
              disabled={!dirty}
              onClick={() => {
                kept.clear();
                setSaveError(null);
              }}
            >
              {m.settings_cancel()}
            </ActionButton>
            <ActionButton
              variant="primary"
              icon={<CheckIcon weight="bold" />}
              disabled={!dirty || invalid}
              action={submitLocal}
              labels={{
                pending: m.settings_saving(),
                success: m.settings_saved(),
                error: m.settings_save_failed(),
              }}
              onError={() => {}}
            >
              {m.settings_save_only()}
            </ActionButton>
          </div>
        )}
      </div>
    </Panel>
  );
}

function CloudProfilesPanel({
  config,
  onSaveValue,
}: {
  config: IaConfigValue;
  onSaveValue: (value: Record<string, unknown>) => Promise<string | null>;
}) {
  const { cloud } = config;
  const activeServerProfile = cloud.profiles.find((profile) => profile.id === cloud.active) ?? null;
  const activeProfileKey = activeServerProfile ? JSON.stringify(activeServerProfile) : '';

  const kept = useDraft(profileDrafts, activeServerProfile?.id ?? '', null);
  const [typedKey, setTypedKey] = useState<{ base: string; value: SecretValue } | null>(null);
  const [errorFor, setErrorFor] = useState(activeProfileKey);
  const keptProfile =
    kept.value?.base === activeProfileKey && activeServerProfile
      ? { ...kept.value.value, apiKey: activeServerProfile.apiKey }
      : activeServerProfile;
  const profileDraft =
    keptProfile && typedKey?.base === activeProfileKey ? { ...keptProfile, apiKey: typedKey.value } : keptProfile;
  const [previousProfileId, setPreviousProfileId] = useState<string | null>(null);
  const [switchedNotice, setSwitchedNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [addSession, setAddSession] = useState(0);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<CloudProfileDraft | null>(null);

  if (errorFor !== activeProfileKey) {
    setErrorFor(activeProfileKey);
    setSaveError(null);
  }

  function editProfile(patch: Partial<CloudProfileDraft>) {
    if (!profileDraft || !activeServerProfile) return;
    const next = { ...profileDraft, ...patch };
    setSaveError(null);
    setTypedKey({ base: activeProfileKey, value: next.apiKey });
    kept.set({ base: activeProfileKey, value: { ...next, apiKey: activeServerProfile.apiKey } });
  }

  function dropProfileDraft() {
    kept.clear();
    setTypedKey(null);
  }

  const profileErrors = profileDraft ? validateProfile(profileDraft) : {};
  const profileInvalid = hasProfileErrors(profileErrors);
  const profileDirty = Boolean(
    activeServerProfile && profileDraft && isProfileDirty(activeServerProfile, profileDraft),
  );
  const controlsLocked = profileDirty || profileInvalid;

  const activeIncomplete = Boolean(activeServerProfile && !isProfileComplete(activeServerProfile));
  const fallbackProfile =
    activeServerProfile && activeIncomplete
      ? pickFallbackProfile(cloud.profiles, activeServerProfile.id, previousProfileId)
      : undefined;

  async function saveCloud(nextCloud: CloudConfigValue): Promise<boolean> {
    const error = await onSaveValue(serializeIaConfig(config, { cloud: nextCloud }));
    setSaveError(error);
    return error === null;
  }

  async function handleSelectActive(nextId: string) {
    if (controlsLocked || nextId === cloud.active) return;
    const prevId = cloud.active || null;
    const nextProfile = cloud.profiles.find((profile) => profile.id === nextId);
    if (!nextProfile) return;
    const ok = await saveCloud({ ...cloud, active: nextId });
    if (ok) {
      setPreviousProfileId(prevId);
      setSwitchedNotice(isProfileComplete(nextProfile) ? m.ia_cloud_switched({ name: nextProfile.name }) : null);
    }
  }

  async function handleReturnToPrevious() {
    if (controlsLocked || !fallbackProfile) return;
    const ok = await saveCloud({ ...cloud, active: fallbackProfile.id });
    if (ok) {
      setPreviousProfileId(null);
      setSwitchedNotice(m.ia_cloud_switched({ name: fallbackProfile.name }));
    }
  }

  async function handleModeChange(nextMode: string) {
    if (controlsLocked) return;
    if (nextMode !== 'fallback' && nextMode !== 'preferred') return;
    if (nextMode === cloud.mode) return;
    await saveCloud({ ...cloud, mode: nextMode });
  }

  async function handleSaveProfile() {
    if (!profileDraft || profileInvalid) return;
    const nextProfiles = cloud.profiles.map((profile) =>
      profile.id === profileDraft.id ? { ...profileDraft, name: profileDraft.name.trim() } : profile,
    );
    const ok = await saveCloud({ ...cloud, profiles: nextProfiles });
    if (!ok) throw new Error(m.settings_save_failed());
    dropProfileDraft();
    setSwitchedNotice(null);
  }

  async function handleAddConfirm(newProfile: CloudProfileDraft) {
    const nextProfiles = [...cloud.profiles, newProfile];
    const prevId = cloud.active || null;
    const ok = await saveCloud({
      ...cloud,
      active: newProfile.id,
      profiles: nextProfiles,
    });
    if (ok) {
      setPreviousProfileId(prevId);
      setSwitchedNotice(null);
    }
  }

  async function handleDeleteConfirm() {
    if (!deleteTarget) return;
    const nextProfiles = cloud.profiles.filter((profile) => profile.id !== deleteTarget.id);
    const removingActive = deleteTarget.id === cloud.active;
    const nextActive = removingActive ? '' : cloud.active;
    const ok = await saveCloud({
      ...cloud,
      active: nextActive,
      profiles: nextProfiles,
    });
    if (ok) {
      setSwitchedNotice(null);
    }
  }

  let activeBadgeLabel: string | null = null;
  let activeBadgeTone: 'neutral' | 'warning' | 'success' = 'success';
  if (profileDraft && activeServerProfile) {
    if (profileDirty) {
      activeBadgeLabel = m.ia_cloud_badge_dirty();
      activeBadgeTone = 'neutral';
    } else if (!isProfileComplete(activeServerProfile)) {
      activeBadgeLabel = m.ia_cloud_badge_incomplete();
      activeBadgeTone = 'warning';
    } else {
      activeBadgeLabel = m.ia_cloud_badge_active();
      activeBadgeTone = 'success';
    }
  }

  return (
    <>
      <Panel title={m.ia_cloud_title()} subtitle={m.ia_cloud_subtitle()}>
        {cloud.profiles.length === 0 ? (
          <EmptyState
            scene="inbox"
            title={m.ia_cloud_empty_title()}
            description={m.ia_cloud_empty_description()}
            action={{
              label: m.ia_cloud_empty_action(),
              onAction: () => {
                setAddSession((count) => count + 1);
                setAddOpen(true);
              },
            }}
          />
        ) : (
          <div className="flex flex-col gap-lg">
            <div className="flex flex-col gap-xs">
              <div className="flex flex-wrap items-end gap-sm">
                <div className="min-w-0 flex-1">
                  <Select
                    label={m.ia_cloud_active_label()}
                    value={cloud.active || undefined}
                    placeholder={m.ia_cloud_active_placeholder()}
                    disabled={controlsLocked}
                    options={cloud.profiles.map((profile) => ({
                      value: profile.id,
                      label: profile.name,
                      description: isProfileComplete(profile)
                        ? m.ia_cloud_option_desc({
                            model: profile.model,
                            rpm: String(profile.perMinute),
                          })
                        : m.ia_cloud_option_incomplete(),
                    }))}
                    onValueChange={(nextId) => {
                      void handleSelectActive(nextId);
                    }}
                  />
                </div>
                <ActionButton
                  variant="outline"
                  icon={<PlusIcon weight="bold" />}
                  disabled={controlsLocked || cloud.profiles.length >= MAX_CLOUD_PROFILES}
                  onClick={() => {
                    setAddSession((count) => count + 1);
                    setAddOpen(true);
                  }}
                >
                  {m.ia_cloud_add()}
                </ActionButton>
                <ActionButton
                  variant="outline"
                  icon={<TrashIcon />}
                  disabled={controlsLocked || !activeServerProfile}
                  aria-label={
                    activeServerProfile
                      ? m.ia_cloud_delete_aria({ name: activeServerProfile.name })
                      : m.ia_cloud_delete()
                  }
                  onClick={() => {
                    if (!activeServerProfile) return;
                    setDeleteTarget(activeServerProfile);
                    setDeleteOpen(true);
                  }}
                >
                  {m.ia_cloud_delete()}
                </ActionButton>
              </div>
              {controlsLocked ? (
                <p className="px-sm text-caption text-muted-foreground">{m.ia_cloud_locked_hint()}</p>
              ) : switchedNotice ? (
                <p aria-live="polite" className="flex items-center gap-xs px-sm text-caption text-foreground">
                  <CheckIcon className="size-icon-sm text-success" aria-hidden="true" />
                  {switchedNotice}
                </p>
              ) : (
                <p className="px-sm text-caption text-muted-foreground">{m.ia_cloud_switch_hint()}</p>
              )}
            </div>

            {activeServerProfile && activeIncomplete && (
              <ProfileNotice
                title={m.ia_cloud_not_ready_title({ name: activeServerProfile.name })}
                text={missingPartsText(activeServerProfile)}
                action={
                  fallbackProfile ? (
                    <ActionButton variant="outline" disabled={controlsLocked} action={handleReturnToPrevious}>
                      {m.ia_cloud_back_to({ name: fallbackProfile.name })}
                    </ActionButton>
                  ) : undefined
                }
              />
            )}

            {profileDraft && activeServerProfile && (
              <>
                <div className="h-px bg-border" />
                <div className="flex flex-col gap-md">
                  <div className="flex min-w-0 items-center gap-sm">
                    <h3
                      className="min-w-0 truncate text-body font-medium"
                      title={m.ia_cloud_profile_heading({ name: profileDraft.name.trim() || activeServerProfile.name })}
                    >
                      {m.ia_cloud_profile_heading({ name: profileDraft.name.trim() || activeServerProfile.name })}
                    </h3>
                    {activeBadgeLabel && (
                      <Badge tone={activeBadgeTone} dot={activeBadgeTone === 'success'} outline={profileDirty}>
                        {activeBadgeLabel}
                      </Badge>
                    )}
                  </div>

                  <div className="grid grid-cols-1 items-start gap-x-lg gap-y-lg sm:grid-cols-2">
                    <div className="min-w-0">
                      <Input
                        label={m.ia_cloud_field_name()}
                        hint={m.ia_cloud_field_name_hint()}
                        error={profileNameErrorText(profileErrors.name)}
                        maxLength={MAX_PROFILE_NAME_LENGTH}
                        value={profileDraft.name}
                        onValueChange={(next) => editProfile({ name: next })}
                      />
                    </div>
                    <div className="min-w-0">
                      <Input
                        label={m.ia_cloud_field_model()}
                        hint={m.ia_cloud_field_model_hint()}
                        placeholder={m.ia_cloud_field_model_placeholder()}
                        value={profileDraft.model}
                        onValueChange={(next) => editProfile({ model: next })}
                      />
                    </div>
                    <div className="min-w-0 sm:col-span-2">
                      <Input
                        label={m.ia_cloud_field_url()}
                        hint={m.ia_cloud_field_url_hint()}
                        error={profileUrlErrorText(profileErrors.url)}
                        value={profileDraft.url}
                        onValueChange={(next) => editProfile({ url: next })}
                      />
                    </div>
                    <div className="min-w-0">
                      <SecretField
                        label={m.ia_cloud_field_key()}
                        value={profileDraft.apiKey}
                        saved={activeServerProfile.apiKey}
                        onChange={(next) => editProfile({ apiKey: toSecretValue(next) })}
                      />
                    </div>
                    <div className="min-w-0">
                      <FieldShell
                        id="ia-cloud-rpm"
                        label={m.ia_cloud_field_rpm()}
                        caption={m.ia_cloud_field_rpm_hint()}
                      >
                        <StepperInput
                          labelledBy="ia-cloud-rpm-label"
                          describedBy="ia-cloud-rpm-hint"
                          value={profileDraft.perMinute}
                          min={MIN_RPM}
                          max={MAX_RPM}
                          step={1}
                          unit={m.ia_cloud_field_rpm_unit()}
                          decreaseLabel={m.ia_cloud_field_rpm_decrease()}
                          increaseLabel={m.ia_cloud_field_rpm_increase()}
                          onValueChange={(next) => editProfile({ perMinute: next })}
                        />
                      </FieldShell>
                    </div>
                    <div className="min-w-0">
                      <Select
                        label={m.ia_cloud_field_reasoning()}
                        hint={m.ia_cloud_field_reasoning_hint()}
                        value={profileDraft.reasoning}
                        options={REASONING_VALUES.map((candidate) => ({
                          value: candidate,
                          label: reasoningLabel(candidate),
                        }))}
                        onValueChange={(next) => {
                          const parsed = parseReasoningValue(next);
                          if (parsed) editProfile({ reasoning: parsed });
                        }}
                      />
                    </div>
                  </div>

                  {saveError && (
                    <p role="alert" className="text-caption text-danger">
                      {saveError}
                    </p>
                  )}

                  {(profileDirty || profileInvalid) && (
                    <div className="flex justify-end gap-sm">
                      <ActionButton
                        variant="ghost"
                        disabled={!profileDirty}
                        onClick={() => {
                          dropProfileDraft();
                          setSaveError(null);
                        }}
                      >
                        {m.settings_cancel()}
                      </ActionButton>
                      <ActionButton
                        variant="primary"
                        icon={<CheckIcon weight="bold" />}
                        disabled={!profileDirty || profileInvalid}
                        action={handleSaveProfile}
                        labels={{
                          pending: m.settings_saving(),
                          success: m.settings_saved(),
                          error: m.settings_save_failed(),
                        }}
                        onError={() => {}}
                      >
                        {m.settings_save_only()}
                      </ActionButton>
                    </div>
                  )}
                </div>
              </>
            )}

            <div className="h-px bg-border" />

            <div className="grid grid-cols-1 items-start gap-x-lg gap-y-lg sm:grid-cols-2">
              <div className="min-w-0">
                <Select
                  label={m.ia_cloud_field_when()}
                  hint={m.ia_cloud_field_when_hint()}
                  value={cloud.mode}
                  disabled={controlsLocked}
                  options={[
                    { value: 'fallback', label: m.ia_cloud_when_fallback() },
                    { value: 'preferred', label: m.ia_cloud_when_preferred() },
                  ]}
                  onValueChange={(next) => {
                    void handleModeChange(next);
                  }}
                />
              </div>
            </div>
          </div>
        )}
      </Panel>

      <AddProfileDialog
        key={addSession}
        open={addOpen}
        onOpenChange={setAddOpen}
        existing={cloud.profiles}
        onConfirm={handleAddConfirm}
      />
      <DeleteProfileDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        profile={deleteTarget}
        isActive={Boolean(deleteTarget && deleteTarget.id === cloud.active)}
        onConfirm={handleDeleteConfirm}
      />
    </>
  );
}

async function saveIaConfig(
  save: () => Promise<unknown>,
  invalidate: () => Promise<unknown>,
  failedMessage: string,
): Promise<string | null> {
  try {
    await save();
    await invalidate();
    return null;
  } catch (error) {
    const first = fieldIssues(error)[0];
    return first ? formatIssue(first, issueCopy) : failedMessage;
  }
}

/** Impostazioni > IA: cloud profile manager, live status of lanes, and local engine parameters. */
export function IaSettingsPanel() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const configQuery = useQuery(trpc.settings.config.queryOptions({ module: 'ia' }, { meta: { inlineError: true } }));
  const statusQuery = useQuery(trpc.ia.status.queryOptions(undefined, { meta: { inlineError: true } }));
  const save = useMutation(trpc.settings.save.mutationOptions({ meta: { inlineError: true } }));

  async function saveIaValue(value: Record<string, unknown>): Promise<string | null> {
    return saveIaConfig(
      () => save.mutateAsync({ module: 'ia', value }),
      () =>
        Promise.all([
          queryClient.invalidateQueries(trpc.settings.config.queryFilter({ module: 'ia' })),
          queryClient.invalidateQueries(trpc.ia.status.queryFilter()),
          queryClient.invalidateQueries(trpc.assistant.state.queryFilter()),
        ]),
      m.settings_save_failed(),
    );
  }

  if (configQuery.isPending) {
    return (
      <Panel title={m.ia_status_title()} subtitle={m.ia_privacy_note()}>
        <LoadingSkeleton label={m.tile_loading()} rows={4} />
      </Panel>
    );
  }

  if (configQuery.isError) {
    return (
      <Panel title={m.ia_status_title()} subtitle={m.ia_privacy_note()}>
        <p className="text-body text-muted-foreground">{m.tile_unavailable()}</p>
      </Panel>
    );
  }

  const config = parseIaConfig(configQuery.data.value);

  return (
    <div className="grid grid-cols-12 items-start gap-lg">
      <div className="order-2 col-span-12 2xl:order-1 2xl:col-span-8">
        <CloudProfilesPanel config={config} onSaveValue={saveIaValue} />
      </div>
      <div className="contents 2xl:order-2 2xl:col-span-4 2xl:flex 2xl:min-w-0 2xl:flex-col 2xl:gap-lg">
        <div className="order-1 col-span-12 2xl:order-none">
          <StatusPanel
            config={config}
            status={statusQuery.data}
            statusPending={statusQuery.isPending}
            statusError={statusQuery.isError}
          />
        </div>
        <div className="order-3 col-span-12 2xl:order-none">
          <LocalEnginePanel config={config} onSaveValue={saveIaValue} />
        </div>
      </div>
    </div>
  );
}
