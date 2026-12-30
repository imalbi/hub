import { ArchiveIcon, CaretRightIcon, GlobeIcon, PlugsIcon, TimerIcon, type Icon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@hub/server';
import { useId, useState, type ReactNode } from 'react';
import { fieldIssues } from '../lib/peer-error.ts';
import { Panel } from '../components/panel.tsx';
import { ActionButton } from '../components/ui/action-button.tsx';
import { Badge } from '../components/ui/badge.tsx';
import { BUTTON_BASE, BUTTON_SIZES, BUTTON_VARIANTS } from '../components/ui/button-styles.ts';
import { Bone } from '../components/ui/loading-skeleton.tsx';
import { Switch } from '../components/ui/switch.tsx';
import { INTERACTION_FOCUS, INTERACTION_PRESS } from '../components/ui/ui-interaction-motion.ts';
import { createDraftStore, useDraft } from '../lib/drafts.ts';
import { localDay } from '../lib/day.ts';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { type Edit, rebase, rebaseNames } from './config-draft.ts';
import { FieldControl, isWide } from './field-control.tsx';
import { issueCopy } from './field-copy.ts';
import { formatIssue, issueTextForCell, issueTextForField, type FieldIssueData } from './issue-text.ts';
import { moduleLabel } from './module-label.ts';
import { getAt, samePath, setAt } from './path.ts';
import { beginRestart } from './restart.ts';
import { buildForm, type Path } from './schema-fields.ts';

type PrivacyData = inferRouterOutputs<AppRouter>['settings']['privacy'];
type ModuleRow = PrivacyData['modules'][number];
type Issue = FieldIssueData & { module: string };

const time = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });
const date = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'long' });

function whenText(at: number) {
  const day = new Date(at);
  return localDay(day) === localDay(new Date())
    ? m.privacy_when_today({ time: time.format(day) })
    : m.privacy_when_day({ day: date.format(day), time: time.format(day) });
}

const toggled = (names: readonly string[], name: string, open: boolean) =>
  open ? names.filter((item) => item !== name) : [...names, name];
const sameNames = (a: readonly string[], b: readonly string[]) => a.toSorted().join() === b.toSorted().join();

type Names = { base: string[]; value: string[] };
type Draft = { agents?: Names; chat?: Names; values: Record<string, Edit> };

const drafts = createDraftStore<Draft>();
const NONE: Draft = { values: {} };

const rowGrid = 'grid grid-cols-privacy items-center gap-x-md';
const disclosure =
  'flex min-h-touch min-w-0 cursor-pointer items-center gap-sm rounded-md text-left focus-visible:outline focus-visible:outline-accent';
// A navigation, so a Link wearing the Button look.
const linkButton = `shrink-0 whitespace-nowrap ${BUTTON_BASE} ${BUTTON_SIZES.md} ${BUTTON_VARIANTS.outline} ${INTERACTION_PRESS} ${INTERACTION_FOCUS}`;

/** Impostazioni > Privacy (plan 264): who may use each module, the fields modules send here, where the data goes. */
export function PrivacySettings() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const page = useQuery(trpc.settings.privacy.queryOptions());
  const save = useMutation(trpc.settings.savePrivacy.mutationOptions({ meta: { inlineError: true } }));
  // What was changed and not saved; the server's value is never copied into it, like the other settings pages.
  const draft = useDraft(drafts, 'privacy', NONE);
  const [blocked, setBlocked] = useState<ReadonlySet<string>>(new Set());
  const [issues, setIssues] = useState<Issue[]>([]);
  const [failed, setFailed] = useState(false);
  const [note, setNote] = useState(false);
  // Remounts controls that keep their own text when the draft is dropped.
  const [resetCount, setResetCount] = useState(0);

  const { data } = page;
  const names = (edit: Names | undefined, current: string[] = []) =>
    edit ? rebaseNames(edit.base, edit.value, current) : current;
  const closedToAgents = names(draft.value.agents, data?.closedToAgents);
  const closedToAssistant = names(draft.value.chat, data?.closedToAssistant);
  const valueOf = (module: ModuleRow) => {
    const edit = draft.value.values[module.name];
    return edit ? rebase(edit.base, edit.value, module.value) : module.value;
  };
  const fields = (data?.modules ?? []).flatMap((module) =>
    module.fields
      .map((path) => ({ module: module.name, path, value: getAt(valueOf(module), path) }))
      .filter(({ path, value }) => JSON.stringify(value) !== JSON.stringify(getAt(module.value, path))),
  );
  const change = (next: Partial<Draft>) => draft.set({ ...draft.value, ...next });
  const dirty =
    data !== undefined &&
    (fields.length > 0 ||
      !sameNames(closedToAgents, data.closedToAgents) ||
      !sameNames(closedToAssistant, data.closedToAssistant));

  const reset = () => {
    draft.clear();
    setBlocked(new Set());
    setIssues([]);
    setFailed(false);
    setResetCount((count) => count + 1);
  };

  async function submit() {
    setFailed(false);
    setNote(false);
    setIssues([]);
    const result = await save.mutateAsync({ closedToAgents, closedToAssistant, fields }).catch((error: unknown) => {
      const refused = fieldIssues(error).map((issue) => ({ ...issue, module: issue.module ?? '' }));
      setIssues(refused);
      setFailed(refused.length === 0);
      throw error;
    });
    if (result.restarting) return beginRestart(queryClient, reset);
    reset();
    setNote(true);
    await queryClient.invalidateQueries();
  }

  const row = (module: ModuleRow) => (
    <PrivacyRow
      key={module.name}
      module={module}
      agentsOpen={!closedToAgents.includes(module.name)}
      chatOpen={!closedToAssistant.includes(module.name)}
      onAgents={(open) =>
        change({ agents: { base: data?.closedToAgents ?? [], value: toggled(closedToAgents, module.name, open) } })
      }
      onChat={(open) =>
        change({ chat: { base: data?.closedToAssistant ?? [], value: toggled(closedToAssistant, module.name, open) } })
      }
    >
      {module.fields.length > 0 && (
        <ModuleFields
          key={resetCount}
          module={module}
          value={valueOf(module)}
          issues={issues.filter((issue) => issue.module === module.name)}
          onEdit={(next) =>
            change({ values: { ...draft.value.values, [module.name]: { base: module.value, value: next } } })
          }
          onBlock={(path, error) =>
            setBlocked((previous) => {
              const next = new Set(previous);
              const key = [module.name, ...path].join('\u0000');
              if (error === null) next.delete(key);
              else next.add(key);
              return next;
            })
          }
        />
      )}
    </PrivacyRow>
  );
  const sorted = data?.modules.toSorted((a, b) => moduleLabel(a.name).localeCompare(moduleLabel(b.name), 'it')) ?? [];
  const others = sorted.filter(({ holds }) => holds === null);
  // An issue of a field shows under it; the row may be closed, so its module is named here as well.
  const issueLines = [
    ...new Set(
      issues.map((issue) => {
        const text = formatIssue(issue, issueCopy);
        return issue.module ? m.settings_issue({ path: moduleLabel(issue.module), message: text }) : text;
      }),
    ),
  ];

  return (
    <div className="@container flex flex-col gap-lg">
      <div className="sticky top-0 z-10 -mb-xs flex flex-col gap-xs bg-surface pt-lg pb-xs">
        <div className="flex flex-wrap items-center gap-lg">
          <h2 className="text-heading">{m.privacy_title()}</h2>
          <div className="ml-auto flex items-center gap-sm">
            <ActionButton variant="outline" disabled={!dirty} onClick={reset}>
              {m.settings_cancel()}
            </ActionButton>
            <ActionButton
              action={submit}
              onError={() => {}}
              disabled={!dirty || blocked.size > 0}
              labels={{
                idle: m.settings_save(),
                pending: m.settings_saving(),
                success: m.settings_saved(),
                error: m.settings_save_failed(),
              }}
            >
              {failed ? m.settings_save_failed() : m.settings_save()}
            </ActionButton>
          </div>
        </div>
        {failed && (
          <p role="alert" className="text-label text-danger">
            {m.privacy_save_failed()}
          </p>
        )}
        {note && <output className="text-label text-muted-foreground">{m.settings_saved_norestart()}</output>}
        {issueLines.length > 0 && (
          <ul role="alert" className="flex flex-col gap-2xs text-label text-danger">
            {issueLines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </div>
      <div className="grid grid-cols-12 items-start gap-lg">
        <Panel title={m.privacy_access_title()} className="col-span-12 @6xl:col-span-7">
          <p className="-mt-md text-caption text-muted-foreground">{m.privacy_access_text()}</p>
          <div className="flex flex-col">
            <div aria-hidden className={`${rowGrid} text-center text-label text-muted-foreground`}>
              <span />
              <span>{m.privacy_agents()}</span>
              <span>{m.privacy_chat()}</span>
            </div>
            {data ? (
              <ul className="divide-y divide-dashed divide-border">
                {sorted.filter(({ holds }) => holds !== null).map(row)}
                {others.length > 0 && <OtherModules modules={others}>{others.map(row)}</OtherModules>}
              </ul>
            ) : page.isError ? (
              <p className="pt-md text-body text-muted-foreground">{m.settings_unavailable()}</p>
            ) : (
              <PrivacyBones />
            )}
          </div>
        </Panel>
        {data && <WherePanel data={data} />}
      </div>
    </div>
  );
}

function PrivacyBones() {
  return (
    <output aria-label={m.settings_loading()} className="flex flex-col divide-y divide-dashed divide-border">
      {Array.from({ length: 7 }, (_, index) => (
        <span key={index} aria-hidden className={`${rowGrid} min-h-3xl`}>
          <span className="flex flex-col gap-xs">
            <Bone className="h-sm w-4xl rounded-full" />
            <Bone className="h-xs w-dock-chip rounded-full" />
          </span>
          <Bone className="mx-auto h-icon w-touch rounded-full" />
          <Bone className="mx-auto h-icon w-touch rounded-full" />
        </span>
      ))}
    </output>
  );
}

function Caret({ open }: { open: boolean }) {
  return (
    <CaretRightIcon
      aria-hidden
      className={`size-icon-sm shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
    />
  );
}

function PrivacyRow({
  module,
  agentsOpen,
  chatOpen,
  onAgents,
  onChat,
  children,
}: {
  module: ModuleRow;
  agentsOpen: boolean;
  chatOpen: boolean;
  onAgents: (open: boolean) => void;
  onChat: (open: boolean) => void;
  /** The settings the module itself sends to this page. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const name = moduleLabel(module.name);
  const badge =
    !agentsOpen && !chatOpen
      ? m.privacy_closed_both()
      : !agentsOpen
        ? m.privacy_closed_agents()
        : !chatOpen
          ? m.privacy_closed_chat()
          : null;
  const { used, refused } = module;
  return (
    <li>
      <div className={`${rowGrid} min-h-3xl py-xs`}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen(!open)}
          className={disclosure}
        >
          <Caret open={open} />
          <span className="flex min-w-0 flex-col">
            <span className="flex flex-wrap items-center gap-x-sm text-body text-foreground">
              {name}
              {badge && <Badge outline>{badge}</Badge>}
            </span>
            {module.holds && <span className="text-caption text-muted-foreground">{module.holds}</span>}
          </span>
        </button>
        <span className="flex justify-center">
          <Switch
            aria-label={m.privacy_switch_agents({ name })}
            checked={agentsOpen}
            onCheckedChange={(next) => onAgents(next)}
          />
        </span>
        <span className="flex justify-center">
          <Switch
            aria-label={m.privacy_switch_chat({ name })}
            checked={chatOpen}
            onCheckedChange={(next) => onChat(next)}
          />
        </span>
      </div>
      {/* Closed bodies stay mounted, so a half-typed value is kept. */}
      <div id={bodyId} hidden={!open} className="pb-md pl-lg">
        <div className="flex flex-col gap-lg rounded-md bg-surface p-md">
          {children || <p className="text-caption text-muted-foreground">{m.privacy_no_fields()}</p>}
          <div className="flex flex-wrap items-end justify-between gap-md">
            <div className="flex flex-col gap-3xs text-caption text-muted-foreground">
              <p>{used ? m.privacy_used({ when: whenText(used.at), who: used.name }) : m.privacy_unused()}</p>
              {refused && <p>{m.privacy_refused({ when: whenText(refused.at), who: refused.name })}</p>}
            </div>
            {children && (
              <Link
                to="/desk/settings/$module"
                params={{ module: module.name }}
                className="text-label text-foreground underline underline-offset-4 focus-visible:outline focus-visible:outline-accent"
              >
                {m.privacy_all_settings({ name })}
              </Link>
            )}
          </div>
        </div>
      </div>
    </li>
  );
}

function ModuleFields({
  module,
  value,
  issues,
  onEdit,
  onBlock,
}: {
  module: ModuleRow;
  value: unknown;
  issues: readonly Issue[];
  onEdit: (value: unknown) => void;
  onBlock: (path: Path, error: string | null) => void;
}) {
  const fields = buildForm(module.schema).fields.filter((field) =>
    module.fields.some((path) => samePath(path, field.path)),
  );
  return (
    <div className="grid grid-cols-2 items-start gap-lg">
      {fields.map((field) => (
        <div
          key={field.path.join('.')}
          className={`min-w-0 ${isWide(field) && field.kind !== 'words' ? 'col-span-2' : ''}`}
        >
          <FieldControl
            field={field}
            value={getAt(value, field.path)}
            saved={getAt(module.value, field.path)}
            error={issueTextForField(issues, field.path, field.kind === 'rows', issueCopy)}
            cellError={
              field.kind === 'rows'
                ? (rowIndex, columnKey) => issueTextForCell(issues, field.path, rowIndex, columnKey, issueCopy)
                : undefined
            }
            onChange={(next) => onEdit(setAt(value, field.path, next))}
            onBlock={(error) => onBlock(field.path, error)}
          />
        </div>
      ))}
    </div>
  );
}

/** Modules that declare no personal data: together at the end, with the same switches once opened. */
function OtherModules({ modules, children }: { modules: readonly ModuleRow[]; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen(!open)}
        className={`${disclosure} min-h-3xl w-full py-xs`}
      >
        <Caret open={open} />
        <span className="flex min-w-0 flex-col">
          <span className="text-label text-foreground">{m.privacy_others({ count: modules.length })}</span>
          <span className="text-caption text-muted-foreground">
            {modules.map(({ name }) => moduleLabel(name)).join(', ')}
          </span>
        </span>
      </button>
      <ul id={bodyId} hidden={!open} className="divide-y divide-dashed divide-border">
        {children}
      </ul>
    </li>
  );
}

function WherePanel({ data }: { data: PrivacyData }) {
  return (
    <Panel title={m.privacy_where_title()} className="col-span-12 @6xl:col-span-5">
      <p className="-mt-md text-caption text-muted-foreground">{m.privacy_where_text()}</p>
      <ul className="divide-y divide-dashed divide-border">
        <WhereRow
          icon={GlobeIcon}
          title={m.privacy_cloud()}
          text={data.cloud ? m.privacy_cloud_on({ name: data.cloud }) : m.privacy_cloud_off()}
        >
          <Link to="/desk/settings/$module" params={{ module: 'ia' }} className={linkButton}>
            {m.privacy_open_ia()}
          </Link>
        </WhereRow>
        <WhereRow
          icon={PlugsIcon}
          title={m.privacy_agents()}
          text={data.mcp ? m.privacy_agents_on({ count: data.agents }) : m.privacy_agents_off()}
        >
          <Link to="/desk/devices" className={linkButton}>
            {m.privacy_open_devices()}
          </Link>
        </WhereRow>
        <WhereRow
          icon={ArchiveIcon}
          title={m.privacy_backup()}
          text={data.backup ? m.privacy_backup_on() : m.privacy_backup_off()}
        >
          <Link to="/desk/settings/core" className={linkButton}>
            {m.privacy_open_core()}
          </Link>
        </WhereRow>
        <WhereRow icon={TimerIcon} title={m.privacy_retention()} text={m.privacy_retention_text()} />
      </ul>
    </Panel>
  );
}

function WhereRow({
  icon: RowIcon,
  title,
  text,
  children,
}: {
  icon: Icon;
  title: string;
  text: string;
  children?: ReactNode;
}) {
  return (
    <li className="flex min-h-3xl items-center gap-md py-xs">
      <RowIcon aria-hidden className="size-icon shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 grow flex-col">
        <span className="text-body text-foreground">{title}</span>
        <span className="text-caption text-muted-foreground">{text}</span>
      </span>
      {children}
    </li>
  );
}
