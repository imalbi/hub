import { fieldIssues } from '../lib/peer-error.ts';
import { SettingsLoading } from './settings-loading.tsx';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Suspense, useState } from 'react';
import { HoldButton } from '../components/hold-button.tsx';
import { ActionButton } from '../components/ui/action-button.tsx';
import { EmptyState } from '../components/ui/empty-state.tsx';
import { LoadingSkeleton } from '../components/ui/loading-skeleton.tsx';
import { Switch } from '../components/ui/switch.tsx';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { moduleUIs } from '../lib/modules.ts';
import { createDraftStore, useDraft } from '../lib/drafts.ts';
import { ContentBoundary } from '../shell/content-boundary.tsx';
import { AdvancedPanel } from './advanced-panel.tsx';
import { ChangesPanel } from './changes-panel.tsx';
import { createConfigDrafts, useConfigDraft } from './config-draft.ts';
import { issueCopy } from './field-copy.ts';
import { formatIssue, type FieldIssueData } from './issue-text.ts';
import { ModuleForm } from './module-form.tsx';
import { moduleLabel } from './module-label.ts';
import { setAt, startsWith } from './path.ts';
import { beginRestart } from './restart.ts';
import { buildForm, type Path } from './schema-fields.ts';

const key = (path: Path) => path.join('\u0000');
const drafts = createConfigDrafts();
const switchDrafts = createDraftStore<boolean | null>();

/** One module's page: its switch, then its config as a form (Essenziale) and JSON blocks (Avanzate), saved together. */
export function ModulePage({ name }: { name: string }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const modules = useQuery(trpc.settings.modules.queryOptions());
  const config = useQuery(trpc.settings.config.queryOptions({ module: name }));
  const save = useMutation(trpc.settings.save.mutationOptions({ meta: { inlineError: true } }));
  const restore = useMutation(trpc.settings.restore.mutationOptions({ meta: { inlineError: true } }));
  // Untouched, the page shows what the server holds without copying it; edits wait here until saved or dropped.
  const edit = useConfigDraft(drafts, name, config.data?.schema, config.data?.value);
  const enabledDraft = useDraft(switchDrafts, name, null);
  const enabledEdit = enabledDraft.value;
  const [blocked, setBlocked] = useState<Record<string, string>>({});
  const [issues, setIssues] = useState<FieldIssueData[]>([]);
  // Remounts controls that keep their own text when the draft is dropped.
  const [resetCount, setResetCount] = useState(0);
  const [note, setNote] = useState<string | null>(null);

  const info = modules.data?.find((entry) => entry.name === name);
  if (modules.data && !info) return <EmptyState scene="search" title={m.page_not_found()} />;
  if (!info || !config.data) return <SettingsLoading title={moduleLabel(name)} module />;

  const { schema, value: stored, hasBackup } = config.data;
  const form = buildForm(schema);
  const value = edit.value;
  const serverEnabled = info.status !== 'off';
  const enabled = enabledEdit ?? serverEnabled;
  // Compared with the server's value, so the draft stops counting once a save has gone through and been read back.
  const dirty =
    JSON.stringify(value) !== JSON.stringify(stored) || (enabledEdit !== null && enabledEdit !== serverEnabled);
  const invalidJson = Object.keys(blocked).length > 0;
  const label = moduleLabel(name);

  const matched = (path: Path) =>
    form.fields.some((field) => startsWith(path, field.path)) ||
    form.blocks.some((block) => startsWith(path, block.path));
  const unmatched = issues.filter((issue) => !matched(issue.path));
  const unmatchedLines = [
    ...new Set(
      unmatched.map((issue) => {
        const text = formatIssue(issue, issueCopy);
        return issue.path.length > 0
          ? m.settings_issue({ path: issue.path.join('.'), message: text })
          : m.settings_issue_root({ message: text });
      }),
    ),
  ];

  const reset = () => {
    edit.clear();
    enabledDraft.clear();
    setBlocked({});
    setIssues([]);
    setResetCount((count) => count + 1);
  };
  const edited = (path: Path, next: unknown) => edit.set(setAt(value, path, next));
  // A control with rows or text that is not a valid value yet holds Salva back until it is.
  const block = (path: Path, error: string | null) =>
    setBlocked((previous) => {
      const next = { ...previous };
      const pathKey = key(path);
      if (error === null) delete next[pathKey];
      else next[pathKey] = error;
      return next;
    });

  function refused(error: unknown): never {
    setIssues(fieldIssues(error));
    throw error;
  }

  async function submit() {
    const result = await save
      .mutateAsync({ module: name, enabled, value: schema && !ownForm ? value : undefined })
      .catch(refused);
    if (result.restarting) return beginRestart(queryClient, reset);
    // Nothing restarts from a terminal: the file is written and the page shows what it holds now.
    reset();
    setNote(m.settings_saved_norestart());
    await queryClient.invalidateQueries();
  }

  async function restoreBackup() {
    const result = await restore.mutateAsync({ confirmed: true });
    if (result.restarting) return beginRestart(queryClient);
    reset();
    setNote(m.settings_saved_norestart());
    await queryClient.invalidateQueries();
  }

  const ui = moduleUIs.find((module) => module.name === name);
  const SettingsHeader = ui?.settingsHeader;
  const SettingsPanel = ui?.settingsPanel;
  const ownForm = ui?.settingsOwnForm === true;
  const showAside = dirty || form.blocks.length > 0;

  const formGrid = schema && !ownForm && (
    <div className="grid grid-cols-12 items-start gap-lg">
      <ModuleForm
        form={form}
        value={value}
        stored={stored}
        resetCount={resetCount}
        issues={issues}
        onEdit={edited}
        onBlock={block}
      >
        {SettingsHeader && serverEnabled && enabled && <SettingsHeader key={resetCount} onSelect={edit.set} />}
      </ModuleForm>
      {showAside && (
        <aside className="sticky top-4xl col-span-5 flex flex-col gap-lg">
          {dirty && (
            <ChangesPanel
              draft={value}
              saved={stored}
              enabledChange={enabledEdit !== null && enabledEdit !== serverEnabled ? enabled : null}
            />
          )}
          {form.blocks.length > 0 && (
            <AdvancedPanel
              blocks={form.blocks}
              value={value}
              issues={issues}
              resetCount={resetCount}
              idKey={key}
              onChange={(blockItem, next, error) => {
                block(blockItem.path, error);
                if (error === null) edited(blockItem.path, next);
              }}
            />
          )}
        </aside>
      )}
    </div>
  );
  const restoreRow = hasBackup && (
    <div className="flex items-center justify-between gap-md">
      <HoldButton
        outline
        label={m.settings_restore_hold()}
        idle={m.settings_restore()}
        done={m.settings_restore_done()}
        onConfirm={restoreBackup}
      />
    </div>
  );

  return (
    <div className="flex flex-col gap-lg">
      <header className="sticky top-0 z-10 -mb-sm flex flex-col gap-xs bg-surface pt-lg pb-sm">
        <div className="flex flex-wrap items-center gap-lg">
          <h2 className="text-heading">{label}</h2>
          <span className="text-label text-muted-foreground">
            {info.kind === 'private' ? m.settings_kind_private() : m.settings_kind_public()}
          </span>
          <Switch
            aria-label={m.settings_module_switch()}
            label={m.settings_module_switch()}
            checked={enabled}
            onCheckedChange={(next) => enabledDraft.set(next)}
          />
          <div className="ml-auto flex items-center gap-sm">
            <ActionButton variant="outline" disabled={!dirty} onClick={reset}>
              {m.settings_cancel()}
            </ActionButton>
            <ActionButton
              action={submit}
              onError={() => {}}
              disabled={!dirty || invalidJson}
              labels={{
                idle: m.settings_save(),
                pending: m.settings_saving(),
                success: m.settings_saved(),
                error: m.settings_save_failed(),
              }}
            >
              {m.settings_save()}
            </ActionButton>
          </div>
        </div>
        {info.benefit && (
          <p className="text-label text-muted-foreground">
            {enabled
              ? m.settings_benefit_on({ benefit: info.benefit })
              : m.settings_benefit_off({ benefit: info.benefit })}
          </p>
        )}
        {info.usedBy && info.usedBy.length > 0 && (
          <p className="text-label text-muted-foreground">
            {m.settings_used_by({ modules: info.usedBy.map(moduleLabel).join(', ') })}
          </p>
        )}
        {(info.status === 'off' || info.remote) && enabledEdit === null && (
          <p className="text-label text-muted-foreground">
            {info.reason === 'other-node' || info.remote
              ? m.settings_other_node_note()
              : info.reason === 'primary-node'
                ? m.settings_primary_node_note()
                : m.settings_off_note()}
          </p>
        )}
        {info.status === 'failed' && <p className="text-label text-danger">{m.settings_failed_note()}</p>}
        {note && <output className="text-label text-muted-foreground">{note}</output>}
        {unmatchedLines.length > 0 && (
          <ul className="flex flex-col gap-2xs text-label text-danger">
            {unmatchedLines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </header>

      {!schema && !SettingsPanel && <p className="text-body text-muted-foreground">{m.settings_no_form()}</p>}
      {SettingsPanel ? (
        <Suspense fallback={<LoadingSkeleton label={m.settings_loading()} rows={4} />}>
          <ContentBoundary key={`${name}/settings`}>
            <SettingsPanel />
          </ContentBoundary>
          {formGrid}
          {restoreRow}
        </Suspense>
      ) : (
        <>
          {formGrid}
          {restoreRow}
        </>
      )}
    </div>
  );
}
