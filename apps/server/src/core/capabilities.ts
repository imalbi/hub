import type { ChatInput, ChatResult, ChatStreamInput, ReasoningEffort } from './llm-http.ts';

export type MailAccount = { label: string; account: string };

export type MailAddress = { name: string | null; email: string | null };

export type MailMessage = {
  id: string;
  messageId: string | null;
  subject: string;
  from: MailAddress | null;
  date: string | null;
  seen: boolean;
  flagged: boolean;
  hasAttachment: boolean | null;
};

export type MailThreadEntry = {
  mailbox: 'inbox' | 'sent';
  folder?: string;
  id: string;
  messageId: string | null;
  inReplyTo: readonly string[];
  subject: string;
  date: string | null;
  counterpart: string | null;
};

export type MailThreadView = {
  /** The seed the thread was asked for. */
  messageId: string;
  key: string;
  /** The last message is the owner's: the other side has not answered yet. */
  waiting: boolean;
  messages: MailThreadEntry[];
};

export type MailThreadAnswer = {
  account: string;
  messageId: string;
  thread: MailThreadView | null;
  status: 'ok' | 'account' | 'missing' | 'timeout';
  resolvedMessageId?: string;
};

export type NewMailEvent = { account: string; messageIds: readonly string[] };

export interface MailCapability {
  onNewMail(listener: (event: NewMailEvent) => void): () => void;
  accounts(): readonly MailAccount[];
  listThreadEntries(account: string, after: string): Promise<{ entries: MailThreadEntry[]; truncated: boolean }>;
  readMessageText(account: string, mailbox: string, id: string): Promise<string | null>;
  threadOf(entries: readonly MailThreadEntry[], messageId: string): MailThreadView | null;
}

export type ExtractionRecord = { source: string; id: string; title: string; snapshot: unknown };
export interface ExtractionNotesCapability {
  list(): { id: string; text: string }[];
  read(
    id: string,
  ): { text: string; about: { source: string; id: string; title: string } | null; snapshot: unknown } | null;
}
export interface ExtractionJobsCapability {
  read(id: string): ExtractionRecord | null;
  linked(account: string, messageIds: readonly string[]): ExtractionRecord[];
}

export type PomodoroDurations = {
  focusMinutes: number;
  shortBreakMinutes: number;
  longBreakMinutes: number;
  longBreakEvery: number;
};
export interface PomodoroDurationsCapability {
  get(): PomodoroDurations;
  subscribe(listener: () => void): () => void;
}

export type LinkedEventFields = { title: string; day: string; start: string | null; end: string | null };
/**
 * Owner events a module keeps in step with its own records. `ref` is `<module>:<kind>:<id>` and its first part is the
 * event's `source`. `upsertLinked` creates, updates and restores; `removeLinked` deletes for good; `ensureLinked` is the
 * backfill: it does nothing when a linked event exists (even soft-deleted in Calendario), else adopts an unlinked owner
 * event of the same day and start whose title contains `adoptTitleIncludes`, else creates one.
 */
export type LinkedChange = LinkedEventFields & { ref: string; removed: boolean };
export type OwnerTimedEvent = { day: string; start: string; end: string | null; title: string };
export interface CalendarCapability {
  /**
   * `listener` runs after an edit, removal or restore of an event whose `ref` starts with `prefix`, whoever made it
   * (desk, deck, assistant, MCP). The capability's own writes never emit, so a listener's write cannot loop back.
   */
  onLinkedChange(prefix: string, listener: (change: LinkedChange) => void): () => void;
  upsertLinked(ref: string, fields: LinkedEventFields): void;
  ensureLinked(ref: string, fields: LinkedEventFields, adoptTitleIncludes?: string): void;
  removeLinked(ref: string): void;
  ownerAllDayEvents(from: string, to: string): { day: string; title: string }[];
  ownerTimedEvents(from: string, to: string): OwnerTimedEvent[];
}

export type PersonRecord = { id: string; name: string };
export type PersonEvent = {
  id: string;
  title: string;
  day: string;
  start: string | null;
  end: string | null;
  place: string | null;
  /** Everyone in "Con chi", this person included, in the owner's order. */
  people: PersonRecord[];
};
/** The one list of people in Hub, kept by Calendario. A module stores its own data by `id` and never copies the name. */
export interface PeopleCapability {
  list(): PersonRecord[];
  /** Finds a person by name, ignoring case, or creates one. */
  ensure(name: string): PersonRecord;
  /** Refuses a name another person already has (CONFLICT). */
  rename(id: string, name: string): void;
  /** Events with this person in "Con chi", removed ones left out, newest first. */
  events(id: string): PersonEvent[];
}

export type BriefSourceItem = { text: string; time: string | null };
/** Extra Brief content a module publishes under a `brief:` registry name. */
export interface BriefSourceCapability {
  items(day: string): BriefSourceItem[];
  /** Other modules whose data these items read: closing any of them closes this source too. */
  reads?: readonly string[];
}

export type LlmLane = 'cloud-first' | 'local-first' | 'cloud' | 'local';
export type LlmResolvedLane = 'local' | 'cloud';
export type LlmLanes = { local: boolean; cloud: boolean };
export type LlmOptions = {
  feature: string;
  lane: LlmLane;
  signal?: AbortSignal;
  reserve?: number;
  timeoutMs?: number;
  localTimeoutMs?: number;
  cloudTimeoutMs?: number;
  /** Waits for a cloud that is working: it is left after this long without data, or at the cloud timeout. */
  cloudSilenceMs?: number;
  /** For the local engine only: the cloud follows its profile. With any reasoning Super-VL wrote for over 100 s and gave no Parere (2026-12-24). */
  reasoningEffort?: ReasoningEffort;
  front?: boolean;
  /** No other model can answer: the cloud is tried even while it rests after a timeout. */
  lastResort?: boolean;
  /** The caller logs a failure itself, so `ia.failed` would say it twice. */
  callerLogs?: boolean;
};
export type LlmChatInput = Omit<ChatInput, 'model' | 'numCtx' | 'signal' | 'reasoningEffort' | 'onData'> & {
  numCtx?: number;
};
export type LlmChatStreamInput = Omit<ChatStreamInput, 'model' | 'numCtx' | 'signal' | 'reasoningEffort' | 'onData'> & {
  numCtx?: number;
};
export type LlmChatResult = ChatResult & { lane: LlmResolvedLane; model: string };

export class LlmUnavailableError extends Error {
  readonly lane: LlmLane;

  constructor(lane: LlmLane, message = 'IA non impostata') {
    super(message);
    this.name = 'LlmUnavailableError';
    this.lane = lane;
  }
}

export interface LlmCapability {
  lanes(): LlmLanes;
  chat(input: LlmChatInput, options: LlmOptions): Promise<LlmChatResult>;
  chatStream(input: LlmChatStreamInput, options: LlmOptions): Promise<LlmChatResult>;
}

/** Extend this interface with the shared contracts that modules actually consume. */
export interface CapabilityMap {
  [name: string]: unknown;
  llm: LlmCapability;
  mail: MailCapability;
  calendar: CalendarCapability;
  people: PeopleCapability;
  extractionNotes: ExtractionNotesCapability;
  extractionJobs: ExtractionJobsCapability;
  'pomodoro-durations': PomodoroDurationsCapability;
}

export type CapabilityRegistry<Contracts extends object = CapabilityMap> = {
  register: <K extends keyof Contracts & string>(name: K, value: Contracts[K]) => void;
  get: <K extends keyof Contracts & string>(name: K) => Contracts[K] | undefined;
  has: (name: string) => boolean;
  list: () => string[];
};

/** A child stages registrations until its module has successfully initialized. */
export function createCapabilityRegistry<Contracts extends object = CapabilityMap>(
  parent?: CapabilityRegistry<Contracts>,
): CapabilityRegistry<Contracts> {
  const values = new Map<string, unknown>();
  return {
    register(name, value) {
      if (values.has(name) || parent?.has(name)) throw new Error(`Duplicate capability: ${name}`);
      values.set(name, value);
    },
    get(name) {
      // Only register writes to this map, preserving the contract associated with each key.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Map erases the key/value correlation. // guard-private: allow Lint rule name, not a token
      return values.has(name) ? (values.get(name) as Contracts[typeof name]) : parent?.get(name);
    },
    has: (name) => values.has(name) || (parent?.has(name) ?? false),
    list: () => [...new Set([...(parent?.list() ?? []), ...values.keys()])],
  };
}
