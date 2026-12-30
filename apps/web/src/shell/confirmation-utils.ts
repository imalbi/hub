import { TRPCClientError } from '@trpc/client';
import { isPeerOfflineError } from '../lib/peer-error.ts';

export interface ConfirmationEntry {
  id: string;
  name: string;
  action: string;
  input?: unknown;
  expiresAt: number;
  label?: string;
  proposal?: boolean;
  turnId: number | null;
  writer: string | null;
}

export interface ConfirmationView {
  chatVisible: boolean;
  writer: string | null;
}

/** Internal callers are shown as the assistant instead of their wire name. */
export function confirmationSpeaker(name: string, assistantLabel: string): string {
  return name === 'assistente' || name === 'extractor' ? assistantLabel : name;
}

/** Readable label sent by the server, falling back to the action path only when absent. */
export function confirmationLabel(item: Pick<ConfirmationEntry, 'label' | 'action'>): string {
  return item.label && item.label.trim().length > 0 ? item.label : item.action;
}

/** Filters out proposals (owned by the chat) and sorts the remaining requests by soonest expiry. */
export function sortPendingConfirmations<T extends Pick<ConfirmationEntry, 'proposal' | 'expiresAt' | 'id'>>(
  entries: readonly T[] | undefined,
): T[] {
  if (!entries) return [];
  return entries
    .filter((entry) => !entry.proposal)
    .toSorted((a, b) => a.expiresAt - b.expiresAt || a.id.localeCompare(b.id));
}

/** Extracts user-visible input without the internal `confirmed` flag. */
export function confirmationData(input: unknown): { hasData: boolean; text: string } {
  if (input === null || input === undefined) return { hasData: false, text: '' };
  if (typeof input === 'object' && !Array.isArray(input)) {
    const entries = Object.entries(input).filter(([key, value]) => key !== 'confirmed' && value !== undefined);
    if (entries.length === 0) return { hasData: false, text: JSON.stringify(input, null, 2) };
    return { hasData: true, text: JSON.stringify(Object.fromEntries(entries), null, 2) };
  }
  return { hasData: true, text: JSON.stringify(input, null, 2) };
}

/** Matches AssistantStateProvider placement: only chat or the matching specialist thread draws a request. */
export function isConfirmationDrawnInChat(
  item: Pick<ConfirmationEntry, 'writer' | 'turnId'>,
  view: ConfirmationView,
): boolean {
  if (item.writer !== null && item.turnId !== null) {
    return view.writer === item.writer;
  }
  return view.chatVisible;
}

/** Formats remaining milliseconds as `m:ss`, clamped at zero. */
export function formatCountdown(expiresAt: number, now: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** True only when the server explicitly says the confirmation is no longer pending. */
export function isNoLongerPendingError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  return error.data?.code === 'PRECONDITION_FAILED' && /no longer pending/i.test(error.message);
}

/** Localized detail for a failed confirmation; never leaks raw server English. */
export function confirmationFailureDetail(error: unknown, labels: { offline: string; generic: string }): string {
  return isPeerOfflineError(error) ? labels.offline : labels.generic;
}

export type ApprovalErrorOutcome = 'release' | 'expired' | 'failed';

/** Decides how chat handles a rejection from `confirmations.confirm`. */
export function classifyApprovalError(error: unknown, isProposal: boolean): ApprovalErrorOutcome {
  if (isPeerOfflineError(error)) return 'release';
  const code: unknown = error instanceof TRPCClientError ? error.data?.code : undefined;
  if (isProposal && (code === undefined || code === 'BAD_REQUEST' || code === 'CONFLICT')) {
    return 'release';
  }
  if (!isProposal && !isNoLongerPendingError(error)) {
    return 'failed';
  }
  return 'expired';
}
