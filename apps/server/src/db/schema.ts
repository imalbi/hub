import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import type { TurnSource } from '../core/assistant-sources.ts';

export const agents = sqliteTable('agents', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  // The owner lets this agent run the actions marked `desktopLauncher` (open a file or a terminal on the PC).
  pcAccess: integer('pc_access', { mode: 'boolean' }).notNull().default(false),
});

export const agentCalls = sqliteTable('agent_calls', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  agentId: integer('agent_id'),
  name: text('name').notNull(),
  action: text('action').notNull(),
  input: text('input').notNull(),
  result: text('result').notNull(),
  durationMs: integer('duration_ms').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
});

export const assistantTurns = sqliteTable('assistant_turns', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  conversationId: text('conversation_id'),
  source: text('source', { enum: ['voice', 'text'] }).notNull(),
  startedAt: integer('started_at', { mode: 'timestamp_ms' }).notNull(),
  endedAt: integer('ended_at', { mode: 'timestamp_ms' }),
  request: text('request'),
  question: text('question'),
  reply: text('reply'),
  status: text('status', {
    enum: [
      'running',
      'success',
      'answered',
      'action_failed',
      'clarification',
      'no_action',
      'unsupported',
      'model_unavailable',
      'cancelled',
      'audio_failed',
      'recognition_failed',
      'interrupted',
      'awaiting_confirmation',
    ],
  }).notNull(),
  outcome: text('outcome'),
  followUp: text('follow_up'),
  sources: text('sources', { mode: 'json' }).$type<TurnSource[]>(),
  actions: text('actions', { mode: 'json' })
    .$type<
      {
        path: string;
        status: 'done' | 'awaiting confirmation' | 'refused' | 'failed' | 'skipped';
      }[]
    >()
    .notNull()
    .default([]),
  unknownTools: text('unknown_tools', { mode: 'json' }).$type<string[]>().notNull().default([]),
  captureMs: integer('capture_ms'),
  transcriptionMs: integer('transcription_ms'),
  planningMs: integer('planning_ms'),
  executionMs: integer('execution_ms'),
});

export const jobs = sqliteTable('jobs', {
  id: text('id').primaryKey(),
  action: text('action').notNull(),
  status: text('status').notNull(),
  startedAt: integer('started_at').notNull(),
  endedAt: integer('ended_at'),
  exitCode: integer('exit_code'),
  endReason: text('end_reason', { enum: ['user_cancel', 'server_shutdown', 'process_interrupted'] }),
  output: text('output').notNull().default('[]'),
});

export const pomodoroSessions = sqliteTable('pomodoro_sessions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  kind: text('kind', { enum: ['focus', 'break'] }).notNull(),
  startedAt: integer('started_at', { mode: 'timestamp_ms' }).notNull(),
  endedAt: integer('ended_at', { mode: 'timestamp_ms' }),
  completed: integer('completed', { mode: 'boolean' }).notNull().default(false),
  tag: text('tag'),
  durationMs: integer('duration_ms'),
});

// The Pomodoro settings saved from the UI, one row (id 1). Absent means the config defaults and sound on.
export const pomodoroSettings = sqliteTable('pomodoro_settings', {
  id: integer('id').primaryKey(),
  focusMinutes: real('focus_minutes').notNull(),
  shortBreakMinutes: real('short_break_minutes').notNull(),
  longBreakMinutes: real('long_break_minutes').notNull(),
  longBreakEvery: integer('long_break_every').notNull(),
  sound: integer('sound', { mode: 'boolean' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

/** `guest`: someone who is not the owner (`core/auth.ts`, `resolveGuest`). */
export const DEVICE_SCOPES = ['deck', 'owner-desk', 'guest'] as const;
export type DeviceScope = (typeof DEVICE_SCOPES)[number];

// A paired phone, tablet, or remote owner browser. Only the SHA-256 of its token is stored, so a leaked database cannot be replayed.
export const devices = sqliteTable('devices', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  scope: text('scope').$type<DeviceScope>().notNull().default('deck'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }).notNull(),
  lastSeenIp: text('last_seen_ip'),
  // The owner lets this device ask the PC for its microphone and for module installs (forwarded over the node link).
  pcAccess: integer('pc_access', { mode: 'boolean' }).notNull().default(false),
});

// A paired node (the PC as secondary). Only the SHA-256 of its token is stored; node tokens never live in `devices`.
export const peers = sqliteTable('peers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  nodeId: text('node_id').notNull().unique(),
  name: text('name').notNull(),
  role: text('role').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }).notNull(),
  lastSeenIp: text('last_seen_ip'),
  lastManifestJson: text('last_manifest_json'),
});

// The owner's own themes. `values` is validated by `themeValuesSchema` on the way in and out; only hex colors reach CSS.
export const themes = sqliteTable('themes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  // The theme it was duplicated from (`ink`, `paper`, `moss`, `stone`, `caelestia` or a custom id), for the picker only.
  base: text('base').notNull(),
  values: text('values', { mode: 'json' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

// Single row (id = 1) while the desktop bar and Hub share one theme; no row when each keeps its own.
export const themeChoice = sqliteTable('theme_choice', {
  id: integer('id').primaryKey(),
  choice: text('choice', { mode: 'json' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

// The widget board of a desk zone, one row per zone. `items` is validated by `layoutItemsSchema` on the way in and out.
export const deskLayouts = sqliteTable('desk_layouts', {
  zone: text('zone').primaryKey(),
  items: text('items', { mode: 'json' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

// A post-it: short text for a local calendar day (`YYYY-MM-DD`). Removing sets `removedAt`, so Annulla can bring it back.
export const notes = sqliteTable('notes', {
  id: text('id').primaryKey(),
  text: text('text').notNull(),
  forDay: text('for_day').notNull(),
  // `desk` for the owner, `agent:<name>` for a note an MCP agent added.
  source: text('source').notNull(),
  aboutSource: text('about_source'),
  aboutId: text('about_id'),
  aboutTitle: text('about_title'),
  // Listed for a Claude session that starts on or after `forDay`.
  forClaude: integer('for_claude', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  removedAt: integer('removed_at', { mode: 'timestamp_ms' }),
});

// A relative whose calendar the owner keeps only to see it. An event or series with a null `person_id` is the owner's.
// `name` is unique ignoring case. `tint` is an accent token name; the four `show*` flags say which pages list the person.
export const calendarPeople = sqliteTable(
  'calendar_people',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    tint: text('tint').notNull().default('accent'),
    showCalendar: integer('show_calendar', { mode: 'boolean' }).notNull().default(true),
    showToday: integer('show_today', { mode: 'boolean' }).notNull().default(true),
    showDeck: integer('show_deck', { mode: 'boolean' }).notNull().default(true),
    showOverview: integer('show_overview', { mode: 'boolean' }).notNull().default(true),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [uniqueIndex('calendar_people_name_idx').on(sql`lower(${table.name})`)],
);

// An event the owner (or an agent) put on the calendar: a local day (`YYYY-MM-DD`) and optional `HH:MM` times.
// `source` is `desk`, `agent:<name>`, or later the name of an import. Removing sets `removedAt`, so Annulla can bring it back.
export const calendarEvents = sqliteTable('calendar_events', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  day: text('day').notNull(),
  start: text('start'),
  end: text('end'),
  // `event`, or `shift` (a person's work span, shown in the week and the agenda, never in the month grid). A shift may end the next day.
  kind: text('kind').notNull().default('event'),
  // The text `person` is legacy (readable for one release, no longer written); `personId` is the calendar.
  person: text('person'),
  personId: text('person_id'),
  place: text('place'),
  seriesId: text('series_id'),
  seriesDay: text('series_day'),
  source: text('source').notNull(),
  // `<module>:<kind>:<id>` of the record a module keeps this event in step with (the `calendar` capability), else null.
  sourceRef: text('source_ref'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  removedAt: integer('removed_at', { mode: 'timestamp_ms' }),
});

// Participants ("Con chi") of a single event. Kept apart from `calendar_events.person_id` (whose calendar holds the event)
// and never returned in `calendar.range`, so assistants, MCP and paired phones never see who the owner is with.
export const calendarEventPeople = sqliteTable(
  'calendar_event_people',
  {
    eventId: text('event_id')
      .notNull()
      .references(() => calendarEvents.id, { onDelete: 'cascade' }),
    personId: text('person_id')
      .notNull()
      .references(() => calendarPeople.id),
    position: integer('position').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.eventId, table.personId] })],
);

export const calendarSeries = sqliteTable('calendar_series', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  kind: text('kind').notNull(),
  person: text('person'),
  personId: text('person_id'),
  days: text('days', { mode: 'json' })
    .$type<
      {
        weekday?: number;
        offset?: number;
        monthDay?: number;
        month?: number;
        start: string | null;
        end: string | null;
      }[]
    >()
    .notNull(),
  every: integer('every'),
  fromDay: text('from_day').notNull(),
  untilDay: text('until_day'),
  source: text('source').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  removedAt: integer('removed_at', { mode: 'timestamp_ms' }),
});

export const calendarSeriesSkips = sqliteTable(
  'calendar_series_skips',
  {
    seriesId: text('series_id')
      .notNull()
      .references(() => calendarSeries.id),
    day: text('day').notNull(),
  },
  (table) => [primaryKey({ columns: [table.seriesId, table.day] })],
);

export const moduleSources = sqliteTable('module_sources', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull(),
  url: text('url').notNull().unique(),
  localPath: text('local_path').notNull(),
  commitSha: text('commit_sha').notNull(),
  addedAt: integer('added_at', { mode: 'timestamp_ms' }).notNull(),
  lastSyncedAt: integer('last_synced_at', { mode: 'timestamp_ms' }).notNull(),
  syncError: text('sync_error'),
});

export const installedModules = sqliteTable('installed_modules', {
  name: text('name').primaryKey(),
  sourceId: text('source_id')
    .notNull()
    .references(() => moduleSources.id),
  modulePath: text('module_path').notNull(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  version: text('version').notNull(),
  installedCommit: text('installed_commit').notNull(),
  installedAt: integer('installed_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

// Single row (id = 1) tracking whether installed/updated/removed modules await a web rebuild and restart.
export const catalogState = sqliteTable('catalog_state', {
  id: integer('id').primaryKey(),
  pendingApply: integer('pending_apply', { mode: 'boolean' }).notNull().default(false),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

export const llmUsage = sqliteTable('llm_usage', {
  day: text('day').primaryKey(),
  count: integer('count').notNull().default(0),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

// One row per cloud profile (default: 'default') keeping rolling 60 s call timestamps and 429 pause across restarts.
export const cloudLimiter = sqliteTable('cloud_limiter', {
  id: integer('id').primaryKey(),
  profile: text('profile').notNull().default('default').unique(),
  callsJson: text('calls_json', { mode: 'json' }).$type<number[]>().notNull(),
  pausedUntil: integer('paused_until').notNull(),
  nextPauseMs: integer('next_pause_ms').notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

export const briefState = sqliteTable('brief_state', {
  id: integer('id').primaryKey(),
  day: text('day').notNull(),
  lastCursorAt: integer('last_cursor_at', { mode: 'timestamp_ms' }).notNull(),
  generatedAt: integer('generated_at', { mode: 'timestamp_ms' }),
  status: text('status', { enum: ['idle', 'ready', 'unavailable', 'error'] }).notNull(),
  summary: text('summary'),
  itemsJson: text('items_json').notNull(),
});

// The Brief written ahead for one day, valid only while the fingerprint of that day's items still matches.
export const briefPrepared = sqliteTable('brief_prepared', {
  day: text('day').primaryKey(),
  fingerprint: text('fingerprint').notNull(),
  summary: text('summary').notNull(),
  preparedAt: integer('prepared_at', { mode: 'timestamp_ms' }).notNull(),
});

// Durable claims survive retries/restarts. An interrupted execution requires manual reconciliation.
export const extractionReviews = sqliteTable('extraction_reviews', {
  id: text('id').primaryKey(),
  reviewJson: text('review_json').notNull(),
  state: text('state', { enum: ['ready', 'executing', 'done', 'failed', 'superseded', 'rejected'] }).notNull(),
  outcomeJson: text('outcome_json'),
});

export const jobSchedules = sqliteTable('job_schedules', {
  id: text('id').primaryKey(),
  action: text('action').notNull(),
  kind: text('kind', { enum: ['daily', 'every'] }).notNull(),
  time: text('time'),
  // Bitmask matching Date.getDay(): bit 0 = Sunday .. bit 6 = Saturday; null means every day.
  weekdays: integer('weekdays'),
  everyMinutes: integer('every_minutes'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  lastRunAt: integer('last_run_at', { mode: 'timestamp_ms' }),
  lastOutcome: text('last_outcome', { enum: ['ok', 'failed', 'skipped'] }),
  lastMessage: text('last_message'),
});

export interface InboxReplyRow {
  label: string;
  action?: string;
  input?: unknown;
  link?: string;
  primary?: boolean;
  outcome?: string;
  undoAction?: string;
  undoInput?: unknown;
}

export interface InboxUndoRow {
  action: string;
  input?: unknown;
}

export const agentResults = sqliteTable(
  'agent_results',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    writer: text('writer').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    readAt: integer('read_at', { mode: 'timestamp_ms' }),
    title: text('title').notNull(),
    summary: text('summary').notNull(),
    link: text('link'),
    dedupeKey: text('dedupe_key'),
    source: text('source'),
    replies: text('replies', { mode: 'json' }).$type<InboxReplyRow[]>(),
    outcome: text('outcome'),
    undo: text('undo', { mode: 'json' }).$type<InboxUndoRow>(),
  },
  (table) => [
    uniqueIndex('agent_results_writer_dedupe_idx').on(table.writer, table.dedupeKey),
    index('agent_results_created_at_idx').on(table.createdAt),
  ],
);

// Single row (id = 1) holding the generated VAPID keypair so keys travel with hub.db backups and replicas.
export const pushVapid = sqliteTable('push_vapid', {
  id: integer('id').primaryKey(),
  publicKey: text('public_key').notNull(),
  privateKey: text('private_key').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
});

// Per-device Web Push subscriptions; revoking a device cascades deletion here.
export const pushSubscriptions = sqliteTable(
  'push_subscriptions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    deviceId: integer('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [index('push_subs_device_idx').on(table.deviceId)],
);

// Per-turn LangGraph checkpoints; deleted as soon as the turn finishes or its last waiting proposal closes.
export const assistantCheckpoints = sqliteTable(
  'assistant_checkpoints',
  {
    threadId: text('thread_id').notNull(),
    checkpointNs: text('checkpoint_ns').notNull(),
    checkpointId: text('checkpoint_id').notNull(),
    parentCheckpointId: text('parent_checkpoint_id'),
    type: text('type').notNull(),
    checkpoint: text('checkpoint').notNull(),
    metadataType: text('metadata_type').notNull(),
    metadata: text('metadata').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.threadId, table.checkpointNs, table.checkpointId] }),
    index('assistant_checkpoints_thread_idx').on(table.threadId),
  ],
);

// Intermediate task writes linked to an assistant checkpoint.
export const assistantCheckpointWrites = sqliteTable(
  'assistant_checkpoint_writes',
  {
    threadId: text('thread_id').notNull(),
    checkpointNs: text('checkpoint_ns').notNull(),
    checkpointId: text('checkpoint_id').notNull(),
    taskId: text('task_id').notNull(),
    idx: integer('idx').notNull(),
    channel: text('channel').notNull(),
    taskPath: text('task_path').notNull(),
    type: text('type').notNull(),
    value: text('value').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.threadId, table.checkpointNs, table.checkpointId, table.taskId, table.idx] }),
    index('assistant_checkpoint_writes_thread_idx').on(table.threadId),
  ],
);

// Waiting assistant proposals that survive restarts; deleted when confirmed, denied, or expired.
export const pendingProposals = sqliteTable(
  'pending_proposals',
  {
    id: text('id').primaryKey(),
    threadId: text('thread_id'),
    agentId: integer('agent_id').notNull(),
    name: text('name').notNull(),
    action: text('action').notNull(),
    label: text('label').notNull(),
    inputJson: text('input_json').notNull(),
    deviceForbidden: integer('device_forbidden', { mode: 'boolean' }).notNull(),
    turnId: integer('turn_id'),
    writer: text('writer'),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    status: text('status').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [
    index('pending_proposals_thread_idx').on(table.threadId),
    index('pending_proposals_expires_idx').on(table.expiresAt),
  ],
);
