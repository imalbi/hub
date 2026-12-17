export type CloudPreset = {
  id: string;
  name: string;
  url: string;
};

export const CLOUD_PRESETS: readonly CloudPreset[] = [
  { id: 'nvidia', name: 'NVIDIA', url: 'https://integrate.api.nvidia.com/v1' },
  { id: 'groq', name: 'Groq', url: 'https://api.groq.com/openai/v1' },
  { id: 'gemini', name: 'Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai/' },
];

export const MAX_CLOUD_PROFILES = 8;
export const MAX_PROFILE_NAME_LENGTH = 40;
export const MIN_RPM = 1;
export const MAX_RPM = 40;
export const DEFAULT_RPM = 30;

export const REASONING_VALUES = ['default', 'none', 'low', 'medium', 'high'] as const;
export type CloudReasoning = (typeof REASONING_VALUES)[number];

export type CloudMode = 'fallback' | 'preferred';

export type SecretValue = { set: true } | string | undefined;

export type CloudProfileDraft = {
  id: string;
  name: string;
  url: string;
  apiKey: SecretValue;
  model: string;
  perMinute: number;
  reasoning: CloudReasoning;
};

export type CloudConfigValue = {
  mode: CloudMode;
  active: string;
  profiles: CloudProfileDraft[];
};

export type IaConfigValue = {
  model: string;
  numCtx: number;
  parallel: number;
  cloud: CloudConfigValue;
};

export type LocalDraft = {
  model: string;
  numCtx: string;
  parallel: string;
};

export type ProfileValidationErrors = {
  name?: 'empty' | 'too_long';
  url?: 'https' | 'invalid';
};

export type LocalValidationErrors = {
  model?: 'empty';
  numCtx?: 'invalid';
  parallel?: 'invalid';
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) ? value : fallback;
}

function parseReasoning(value: unknown): CloudReasoning {
  for (const candidate of REASONING_VALUES) {
    if (value === candidate) return candidate;
  }
  return 'default';
}

function parseSecret(value: unknown): SecretValue {
  if (typeof value === 'string') return value;
  if (isRecord(value) && value.set === true) return { set: true };
  return undefined;
}

function parseProfile(raw: unknown): CloudProfileDraft | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id).trim();
  const name = asString(raw.name).trim();
  if (!id || !name) return null;
  const perMinuteRaw = asInt(raw.perMinute, DEFAULT_RPM);
  const perMinute = Math.min(MAX_RPM, Math.max(MIN_RPM, perMinuteRaw));
  return {
    id,
    name,
    url: asString(raw.url),
    apiKey: parseSecret(raw.apiKey),
    model: asString(raw.model),
    perMinute,
    reasoning: parseReasoning(raw.reasoning),
  };
}

/** Parse the redacted `settings.config` value for `ia` into typed defaults. */
export function parseIaConfig(raw: unknown): IaConfigValue {
  const root = isRecord(raw) ? raw : {};
  const cloudRaw = isRecord(root.cloud) ? root.cloud : {};
  const profilesRaw = Array.isArray(cloudRaw.profiles) ? cloudRaw.profiles : [];
  const profiles = profilesRaw.map(parseProfile).filter((profile): profile is CloudProfileDraft => profile !== null);
  return {
    model: asString(root.model, 'local:qwen4-35b-a3b-compact'),
    numCtx: asInt(root.numCtx, 16384),
    parallel: asInt(root.parallel, 1),
    cloud: {
      mode: cloudRaw.mode === 'preferred' ? 'preferred' : 'fallback',
      active: asString(cloudRaw.active).trim(),
      profiles,
    },
  };
}

export function isSecretSet(value: SecretValue): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  return isRecord(value) && value.set;
}

export function isProfileComplete(profile: CloudProfileDraft): boolean {
  return Boolean(profile.url.trim() && isSecretSet(profile.apiKey) && profile.model.trim());
}

export function missingProfileParts(profile: CloudProfileDraft): Array<'url' | 'apiKey' | 'model'> {
  const missing: Array<'url' | 'apiKey' | 'model'> = [];
  if (!isSecretSet(profile.apiKey)) missing.push('apiKey');
  if (!profile.model.trim()) missing.push('model');
  if (!profile.url.trim()) missing.push('url');
  return missing;
}

export function validateProfile(draft: CloudProfileDraft): ProfileValidationErrors {
  const errors: ProfileValidationErrors = {};
  const name = draft.name.trim();
  if (name.length === 0) errors.name = 'empty';
  else if (name.length > MAX_PROFILE_NAME_LENGTH) errors.name = 'too_long';

  const url = draft.url.trim();
  if (url.length > 0) {
    if (!url.startsWith('https://')) {
      errors.url = 'https';
    } else {
      try {
        const parsed = new URL(url);
        if (!parsed.hostname) errors.url = 'invalid';
      } catch {
        errors.url = 'invalid';
      }
    }
  }
  return errors;
}

export function hasProfileErrors(errors: ProfileValidationErrors): boolean {
  return errors.name !== undefined || errors.url !== undefined;
}

export function localDraftFromConfig(config: IaConfigValue): LocalDraft {
  return {
    model: config.model,
    numCtx: String(config.numCtx),
    parallel: String(config.parallel),
  };
}

export function validateLocal(draft: LocalDraft): LocalValidationErrors {
  const errors: LocalValidationErrors = {};
  if (draft.model.trim().length === 0) errors.model = 'empty';
  const numCtx = Number(draft.numCtx.trim());
  if (!Number.isInteger(numCtx) || numCtx < 1024) errors.numCtx = 'invalid';
  const parallel = Number(draft.parallel.trim());
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 4) errors.parallel = 'invalid';
  return errors;
}

export function hasLocalErrors(errors: LocalValidationErrors): boolean {
  return errors.model !== undefined || errors.numCtx !== undefined || errors.parallel !== undefined;
}

function sameSecret(left: SecretValue, right: SecretValue): boolean {
  if (left === undefined && right === undefined) return true;
  if (typeof left === 'string' && typeof right === 'string') return left === right;
  return isRecord(left) && left.set && isRecord(right) && right.set;
}

export function isProfileDirty(saved: CloudProfileDraft, draft: CloudProfileDraft): boolean {
  return (
    saved.name !== draft.name ||
    saved.url !== draft.url ||
    !sameSecret(saved.apiKey, draft.apiKey) ||
    saved.model !== draft.model ||
    saved.perMinute !== draft.perMinute ||
    saved.reasoning !== draft.reasoning
  );
}

export function isLocalDirty(saved: IaConfigValue, draft: LocalDraft): boolean {
  return (
    saved.model !== draft.model ||
    String(saved.numCtx) !== draft.numCtx.trim() ||
    String(saved.parallel) !== draft.parallel.trim()
  );
}

/** Suggest a unique display name (<= 40 chars) for a newly added preset or custom profile. */
export function nextPresetName(base: string, existing: readonly CloudProfileDraft[]): string {
  const used = new Set(existing.map((profile) => profile.name.trim().toLowerCase()));
  const root = base.trim().slice(0, MAX_PROFILE_NAME_LENGTH);
  if (!used.has(root.toLowerCase())) return root;
  for (let index = 2; index < 100; index++) {
    const suffix = ` ${index}`;
    const candidate = `${root.slice(0, MAX_PROFILE_NAME_LENGTH - suffix.length)}${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return root;
}

/** Derive a unique profile id (<= 40 chars) from its display name. */
export function makeProfileId(name: string, existing: readonly CloudProfileDraft[]): string {
  const used = new Set(existing.map((profile) => profile.id));
  const slug =
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, MAX_PROFILE_NAME_LENGTH) || 'profilo';
  if (!used.has(slug)) return slug;
  for (let index = 2; index < 100; index++) {
    const suffix = `-${index}`;
    const candidate = `${slug.slice(0, MAX_PROFILE_NAME_LENGTH - suffix.length)}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${slug.slice(0, 32)}-${Date.now().toString(36).slice(-7)}`;
}

/** Pick the best ready profile to return to when the currently selected profile is incomplete. */
export function pickFallbackProfile(
  profiles: readonly CloudProfileDraft[],
  activeId: string,
  previousId: string | null,
): CloudProfileDraft | undefined {
  if (previousId && previousId !== activeId) {
    const previous = profiles.find((profile) => profile.id === previousId && isProfileComplete(profile));
    if (previous) return previous;
  }
  return profiles.find((profile) => profile.id !== activeId && isProfileComplete(profile));
}

/** Convert a profile draft into the wire payload for `settings.save`. */
export function serializeProfile(draft: CloudProfileDraft): Record<string, unknown> {
  const apiKey =
    typeof draft.apiKey === 'string'
      ? draft.apiKey.trim()
      : isRecord(draft.apiKey) && draft.apiKey.set
        ? { set: true }
        : undefined;
  return {
    id: draft.id,
    name: draft.name.trim(),
    url: draft.url.trim(),
    ...(apiKey !== undefined ? { apiKey } : {}),
    model: draft.model.trim(),
    perMinute: draft.perMinute,
    reasoning: draft.reasoning,
  };
}

export function serializeIaConfig(
  config: IaConfigValue,
  overrides?: {
    cloud?: CloudConfigValue;
    local?: LocalDraft;
  },
): Record<string, unknown> {
  const cloud = overrides?.cloud ?? config.cloud;
  const model = overrides?.local ? overrides.local.model.trim() : config.model;
  const numCtx = overrides?.local ? Number(overrides.local.numCtx.trim()) : config.numCtx;
  const parallel = overrides?.local ? Number(overrides.local.parallel.trim()) : config.parallel;
  return {
    model,
    numCtx,
    parallel,
    cloud: {
      mode: cloud.mode,
      active: cloud.active,
      profiles: cloud.profiles.map(serializeProfile),
    },
  };
}
