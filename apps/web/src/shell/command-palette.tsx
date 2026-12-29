import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { keepPreviousData, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouter } from '@tanstack/react-router';
import { getUntypedClient } from '@trpc/client';
import { KeyboardIcon, LightningIcon } from '@phosphor-icons/react';
import { CommandPalette, type CommandItem } from '../components/ui/command-palette.tsx';
import { useTRPC, useTRPCClient } from '../lib/trpc.ts';
import { formatPeerError } from '../lib/peer-error.ts';
import { refreshAfterAction } from '../lib/refresh-after-action.ts';
import { useDebouncedValue } from '../lib/use-debounced-value.ts';
import { setShortcutsOpen } from './shortcuts-store.ts';
import { WebcamDialog } from '../modules/system/webcam.tsx';
import { useLiveModuleUIs, useIsOn } from '../lib/enabled-modules.ts';
import { moduleUIs } from '../lib/modules.ts';
import { useZones, zoneAt, zones as allZones } from './zones.ts';
import { m } from '../paraglide/messages.js';
import { useOptionalAssistantState } from './assistant-state.tsx';
import { useNodeState } from '../lib/node-state.ts';
import { allAwake } from '../modules/wake/awake.ts';
import { PaletteForm } from './palette-form.tsx';
import { paletteFields, type RegistryAction } from './palette-input.ts';
import { useHubSearch } from './use-hub-search.ts';

function recentPaths(): string[] {
  try {
    const paths: unknown = JSON.parse(localStorage.getItem('hub.palette.recent') ?? '[]');
    return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : [];
  } catch {
    return [];
  }
}

function actionZone(path: string) {
  const name = path.split('.')[0];
  const module = moduleUIs.find((ui) => ui.name === name);
  const builtins: Record<string, string> = {
    audio: 'media',
    media: 'media',
    pomodoro: 'overview',
    system: 'system',
    health: 'system',
    devices: 'devices',
    pairing: 'devices',
    theme: 'settings',
    wake: 'system',
  };
  const zone =
    module?.zone ??
    allZones.find((item) => item.id === (module?.sections?.[0]?.zone ?? builtins[name ?? ''] ?? 'overview'));
  return zone?.label() ?? m.zone_overview();
}

// Records are asked for from this many characters on, after this long without a key press (step 64).
const RECORD_MIN = 2;
const RECORD_DELAY = 150;
// The palette keeps this many rows of a source, whatever it returns.
const RECORD_ROWS = 3;
const HUB_ROWS = 5;

/**
 * Record groups for a query: one request per source of the live modules, in parallel. The key holds the trimmed query,
 * so an answer for an older one lands in another cache entry and never in the list; TanStack aborts the request that
 * lost its observer (the `signal`), and `keepPreviousData` keeps the last rows on screen between two keys. A source
 * that fails has no data and shows nothing.
 */
function useRecordItems(query: string, open: boolean) {
  const router = useRouter();
  const zones = useZones();
  const sources = useLiveModuleUIs().flatMap((ui) => [ui.records ?? []].flat());
  const trimmed = query.trim();
  const asked = useDebouncedValue(trimmed, trimmed.length < RECORD_MIN ? 0 : RECORD_DELAY);
  const answers = useQueries({
    queries: sources.map((source) => ({
      queryKey: ['palette-records', source.id, asked],
      queryFn: ({ signal }: { signal: AbortSignal }) => source.search(asked, signal),
      enabled: open && asked.length >= RECORD_MIN,
      retry: false,
      placeholderData: keepPreviousData,
    })),
  });
  // `href` is kept beside each row so Hub's search can leave out what a module already shows.
  const records: { href: string; item: CommandItem }[] = [];
  if (trimmed.length < RECORD_MIN) return records;
  return sources.flatMap((source, index) => {
    const answer = answers[index]?.data;
    if (!answer?.rows.length) return [];
    const allHref = source.allHref?.(trimmed);
    const zone = allHref ? zoneAt(allHref.split('?')[0] ?? '', zones)?.label() : undefined;
    const aside: CommandItem['groupAside'] = {
      text: String(answer.total),
      ...(allHref && zone && answer.total > RECORD_ROWS
        ? { link: { label: m.palette_all_in({ zone }), onSelect: () => router.history.push(allHref) } }
        : {}),
    };
    return answer.rows.slice(0, RECORD_ROWS).map((row) => ({
      href: row.href,
      item: {
        id: `record:${source.id}:${row.id}`,
        label: row.title,
        detail: row.detail,
        badges: row.badges,
        group: source.label(),
        always: true,
        groupAside: aside,
        onSelect: () => router.history.push(row.href),
      } satisfies CommandItem,
    }));
  });
}

/** The desk's command palette, rendered inline in the expanded dock. */
export function DeskCommandPalette({
  open,
  onOpenChange,
  belowField,
  onTriggerFocus,
  onOpenAssistant,
  onAsk,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  belowField?: React.ReactNode;
  onTriggerFocus?: () => void;
  onOpenAssistant?: () => void;
  onAsk?: () => void;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const [webcamOpen, setWebcamOpen] = useState(false);
  const wasWebcamOpen = useRef(false);
  useEffect(() => router.subscribe('onBeforeNavigate', () => setWebcamOpen(false)), [router]);
  // An effect event: the dock passes a new callback each render, and a re-run inside the wait cancelled the timer.
  const focusTrigger = useEffectEvent(() => onTriggerFocus?.());
  useEffect(() => {
    const closed = wasWebcamOpen.current && !webcamOpen && !open;
    wasWebcamOpen.current = webcamOpen;
    if (!closed) return undefined;
    // Wait past Dialog's 220ms exit transition so the page is no longer inert when focus returns.
    const timer = window.setTimeout(focusTrigger, 240);
    return () => window.clearTimeout(timer);
  }, [webcamOpen, open]);
  const isOn = useIsOn();
  const assistantState = useOptionalAssistantState();
  const [query, setQuery] = useState('');
  const records = useRecordItems(query, open);
  // More than the rows shown, so five are left after dropping what the records already show.
  const hub = useHubSearch(query, { limit: HUB_ROWS * 2, enabled: open });
  const assistant = useQuery(trpc.assistant.state.queryOptions(undefined, { enabled: open, staleTime: Infinity }));
  useEffect(() => {
    if (!open || !assistant.data?.enabled) return;
    client.assistant.warm.mutate().catch(() => undefined);
    // A question from here goes to the current conversation: another device may have started a new one.
    void queryClient.invalidateQueries({ queryKey: trpc.assistant.conversation.queryKey() });
  }, [open, assistant.data?.enabled, client, queryClient, trpc]);

  function askAssistant(text: string) {
    onAsk?.();
    assistantState?.askFromBar(text);
    if (router.state.location.pathname.replace(/\/$/, '') === '/desk/assistant') {
      void navigate({ to: '/desk/assistant', search: {} });
    } else onOpenAssistant?.();
  }
  const [recent, setRecent] = useState(recentPaths);
  const zones = useZones();
  const registry = useQuery(trpc.registry.list.queryOptions(undefined, { enabled: open, meta: { inlineError: true } }));
  const wakeTargets = useQuery(trpc.wake.targets.queryOptions(undefined, { enabled: open && isOn('wake') }));
  const wakeAwake = allAwake(wakeTargets.data ?? [], useNodeState());
  useEffect(() => {
    try {
      localStorage.setItem('hub.palette.recent', JSON.stringify(recent));
    } catch {
      /* Storage is optional. */
    }
  }, [recent]);

  async function run(action: RegistryAction, input?: unknown) {
    await getUntypedClient(client).mutation(action.path, input);
    setRecent((current) => [action.path, ...current.filter((path) => path !== action.path)]);
    // Registry actions also change query-only state such as widget layouts and paired devices.
    await refreshAfterAction(queryClient);
  }

  const actions = (registry.data ?? [])
    // An action whose schema the palette cannot draw has no way to run from here: it stays out of the list.
    .filter(
      (action) =>
        action.kind === 'mutation' &&
        action.palette &&
        action.path !== 'audio.stepVolume' &&
        !(wakeAwake && action.path === 'wake.send') &&
        paletteFields(action.schema, action.danger) !== null,
    )
    .toSorted((a, b) => {
      const first = recent.indexOf(a.path);
      const second = recent.indexOf(b.path);
      return (first < 0 ? recent.length : first) - (second < 0 ? recent.length : second);
    });

  const hubItems = hub.rows
    .filter((row) => !records.some((record) => record.href === row.href))
    .slice(0, HUB_ROWS)
    .map((row): CommandItem => ({
      id: `hub:${row.key}`,
      label: row.title,
      detail: [row.date, row.module].filter(Boolean).join(' · '),
      group: m.search_group(),
      always: true,
      groupAside: { text: String(hub.total) },
      onSelect: () => router.history.push(row.href),
    }));

  // The one place that orders the groups: records, In Hub, Vai a, Azioni (the palette keeps the order of first
  // appearance).
  const items: CommandItem[] = [
    ...records.map((record) => record.item),
    ...hubItems,
    ...zones.map((zone) => ({
      id: `goto:${zone.id}`,
      label: zone.label(),
      group: m.palette_goto(),
      icon: <zone.icon />,
      // The router navigates in place; a full page load would drop the live connection and every cache.
      onSelect: () => void navigate({ to: zone.path, params: zone.params }),
    })),
    {
      id: 'shortcuts',
      label: m.shortcuts_title(),
      group: m.palette_actions(),
      icon: <KeyboardIcon />,
      keywords: ['tasti'],
      onSelect: () => setShortcutsOpen(true),
    },
    ...actions.map((action): CommandItem => {
      const fields = paletteFields(action.schema, action.danger);
      // Danger and input open a page; a danger one only through the hold inside it.
      const needsPage = action.danger || (fields?.length ?? 0) > 0;
      return {
        id: action.path,
        label: action.label,
        group: action.path.startsWith('theme.') ? m.palette_appearance() : m.palette_actions(),
        icon: <LightningIcon />,
        keywords: [action.description],
        note: action.schema ? m.palette_needs_input() : undefined,
        meta: actionZone(action.path),
        ...(needsPage
          ? {
              // oxlint-disable-next-line react/no-unstable-nested-components -- `view` is called as a function by the palette, never mounted as a component, so PaletteForm keeps its identity.
              view: () => <PaletteForm action={action} run={(input) => run(action, input)} />,
            }
          : { onSelect: () => run(action) }),
      };
    }),
    ...(isOn('system')
      ? [
          {
            id: 'target:webcam',
            label: m.webcam_action_name(),
            group: m.palette_actions(),
            target: () => setWebcamOpen(true),
          },
        ]
      : []),
    ...(assistant.data?.enabled && query.trim().split(/\s+/).length >= 2
      ? [
          {
            id: 'assistant:ask',
            label: m.assistant_ask({ query: query.trim() }),
            group: m.assistant_group(),
            always: true,
            onSelect: () => askAssistant(query.trim()),
          },
        ]
      : []),
  ];

  return (
    <>
      <WebcamDialog open={webcamOpen} onOpenChange={setWebcamOpen} />
      <CommandPalette
        inline
        open={open}
        hotkey=""
        belowField={belowField}
        shortcutHint={
          <span aria-hidden="true" className="shrink-0 text-caption text-muted-foreground">
            Ctrl K
          </span>
        }
        items={items}
        loading={registry.isPending}
        onOpenChange={onOpenChange}
        onQueryChange={setQuery}
        emptyGroup={
          assistant.data?.enabled && query.trim().split(/\s+/).length >= 2
            ? undefined
            : { heading: m.palette_actions(), text: (typed) => m.palette_no_actions({ query: typed }) }
        }
        emptyText={(query) =>
          registry.isError ? m.palette_error() : registry.isPending ? m.palette_loading() : m.palette_empty({ query })
        }
        copy={{
          dialog: m.palette_title(),
          search: m.dock_ask_or_run(),
          list: m.palette_title(),
          triggerLabel: m.dock_search(),
          triggerName: m.palette_open(),
          escape: m.palette_escape(),
          move: m.palette_move(),
          open: m.palette_open_hint(),
          back: m.palette_back(),
          pending: m.action_pending(),
          failed: m.palette_error(),
        }}
        formatError={(error) => formatPeerError(error, m.pc_off(), m.palette_error())}
      />
    </>
  );
}
