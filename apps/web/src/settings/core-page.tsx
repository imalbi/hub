import { fieldIssues } from '../lib/peer-error.ts';
import { SettingsLoading } from './settings-loading.tsx';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from '../lib/zod-csp.ts';
import { ActionButton } from '../components/ui/action-button.tsx';
import { useTRPC } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';
import { ChangesPanel } from './changes-panel.tsx';
import { createConfigDrafts, useConfigDraft } from './config-draft.ts';
import { ModuleForm } from './module-form.tsx';
import { setAt, startsWith } from './path.ts';
import { beginRestart } from './restart.ts';
import { buildForm, type Path } from './schema-fields.ts';

const drafts = createConfigDrafts();

/** Impostazioni > Sistema e agenti: the editable core config sections (`mcp`, `jobs`, `backup`, `assistant`, `brief`), never `server`. */
export function CoreSettings() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const config = useQuery(trpc.settings.core.queryOptions());
  const save = useMutation(trpc.settings.saveCore.mutationOptions({ meta: { inlineError: true } }));
  const draft = useConfigDraft(drafts, 'core', config.data?.schema, config.data?.value);
  const [issues, setIssues] = useState<{ path: string[]; message: string }[]>([]);
  const [note, setNote] = useState(false);
  if (!config.data) return <SettingsLoading title={m.settings_core()} />;
  const stored = config.data.value;
  const value = draft.value;
  const dirty = JSON.stringify(value) !== JSON.stringify(stored);
  const form = buildForm(config.data.schema);
  const issueText = (path: Path) =>
    issues
      .filter((issue) => startsWith(issue.path, path))
      .map((issue) => issue.message)
      .join(' ') || undefined;
  function refused(error: unknown): never {
    setIssues(fieldIssues(error));
    throw error;
  }
  async function submit() {
    const result = await save.mutateAsync(editable(value)).catch(refused);
    if (result.restarting) return beginRestart(queryClient, draft.clear);
    draft.clear();
    setNote(true);
    await queryClient.invalidateQueries();
  }
  return (
    <div className="flex flex-col gap-lg">
      <div className="sticky top-0 z-10 -mb-xs flex flex-wrap items-center gap-lg bg-surface pt-lg pb-xs">
        <h2 className="text-heading">{m.settings_core()}</h2>
        <div className="ml-auto flex items-center gap-sm">
          <ActionButton
            variant="outline"
            disabled={!dirty}
            onClick={() => {
              draft.clear();
              setIssues([]);
            }}
          >
            {m.settings_cancel()}
          </ActionButton>
          <ActionButton
            action={submit}
            onError={() => {}}
            disabled={!dirty}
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
      {note && <output className="text-label text-muted-foreground">{m.settings_saved_norestart()}</output>}
      <div className="grid grid-cols-12 items-start gap-lg">
        <ModuleForm
          form={form}
          value={value}
          stored={stored}
          resetCount={0}
          issueText={issueText}
          onEdit={(path, next) => draft.set(setAt(value, path, next))}
          onBlock={() => {}}
        />
        {dirty && (
          <aside className="sticky top-3xl col-span-5">
            <ChangesPanel draft={value} saved={stored} enabledChange={null} />
          </aside>
        )}
      </div>
    </div>
  );
}

const editableSchema = z.object({
  assistant: z.object({
    enabled: z.boolean(),
  }),
  // `closedModules` is left out: Impostazioni > Privacy owns it, and the server keeps what a save does not send.
  mcp: z.object({ enabled: z.boolean(), client: z.enum(['claude', 'codex']) }),
  jobs: z.object({ maxConcurrent: z.number() }),
  // An emptied folder field means "next to the database": leave it out rather than send an empty string.
  backup: z.object({
    enabled: z.boolean(),
    dir: z
      .string()
      .optional()
      .transform((dir) => dir || undefined),
  }),
  brief: z.object({
    monday: z.number(),
    tuesday: z.number(),
    wednesday: z.number(),
    thursday: z.number(),
    friday: z.number(),
    saturday: z.number(),
    sunday: z.number(),
  }),
});

function editable(value: unknown) {
  return editableSchema.parse(value);
}
