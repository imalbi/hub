import { useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowUpIcon,
  CalendarBlankIcon,
  CaretUpIcon,
  ChatsIcon,
  CircleNotchIcon,
  MicrophoneIcon,
  MicrophoneSlashIcon,
  SparkleIcon,
  SquareIcon,
  SquaresFourIcon,
  type Icon,
} from '@phosphor-icons/react';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { Sheet } from '../components/ui/sheet.tsx';
import { useInteractionReducedMotion } from '../components/ui/ui-interaction-motion.ts';
import { m } from '../paraglide/messages.js';
import { useAssistantState } from './assistant-state.tsx';
import { DeskVoice } from './voice.tsx';
import { useZones, zoneAt } from './zones.ts';

interface PrimaryNavItem {
  id: string;
  to: '/desk' | '/desk/$module' | '/desk/messaggi' | '/desk/assistant';
  params?: { module: string };
  icon: Icon;
  label: string;
  badge?: number;
  active: boolean;
}

const PILL_CLASS =
  'fixed right-md bottom-phone-pill-bottom left-md z-40 desk-glass flex min-h-ball items-end gap-xs rounded-full border border-glass-border p-xs shadow-lg';

const CIRCLE_BTN_CLASS =
  'flex size-touch shrink-0 items-center justify-center rounded-full text-foreground transition-colors hover:bg-muted focus-visible:outline focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-40';

/** Bottom glass pill on phone (<48rem): page sheet trigger + Assistente status chip or live prompt input (decisions 6, 10, 11, 12). */
export function PhonePill({ inboxUnreadCount }: { inboxUnreadCount: number }) {
  const location = useRouterState({ select: (state) => state.location });
  const navigate = useNavigate();
  const zones = useZones();
  const assistant = useAssistantState();
  const reduced = useInteractionReducedMotion();
  const [navOpen, setNavOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const pathname = location.pathname.replace(/\/$/, '') || '/desk';
  const onAssistantPage = pathname === '/desk/assistant';
  const activeTab = new URLSearchParams(location.searchStr).get('tab') === 'inbox' ? 'inbox' : 'chat';

  const calendarZone = zones.find((zone) => zone.id === 'calendar');
  const messagesZone = zones.find((zone) => zone.id === 'messages');
  const currentZone = zoneAt(pathname, zones);

  const CurrentIcon: Icon =
    pathname === '/desk'
      ? SquaresFourIcon
      : pathname === '/desk/calendar'
        ? CalendarBlankIcon
        : pathname === '/desk/messaggi'
          ? ChatsIcon
          : onAssistantPage
            ? SparkleIcon
            : (currentZone?.icon ?? SquaresFourIcon);

  const currentLabel =
    pathname === '/desk'
      ? m.today_title()
      : pathname === '/desk/calendar'
        ? (calendarZone?.label() ?? m.today_title())
        : pathname === '/desk/messaggi'
          ? (messagesZone?.label() ?? m.zone_messages())
          : onAssistantPage
            ? m.assistant_title()
            : (currentZone?.label() ?? m.today_title());

  const primaryItems: PrimaryNavItem[] = [
    {
      id: 'overview',
      to: '/desk',
      icon: SquaresFourIcon,
      label: m.today_title(),
      active: pathname === '/desk',
    },
    ...(calendarZone
      ? [
          {
            id: 'calendar',
            to: '/desk/$module' as const,
            params: { module: 'calendar' },
            icon: CalendarBlankIcon,
            label: calendarZone.label(),
            active: pathname === '/desk/calendar',
          },
        ]
      : []),
    ...(messagesZone
      ? [
          {
            id: 'messages',
            to: '/desk/messaggi' as const,
            icon: ChatsIcon,
            label: messagesZone.label(),
            active: pathname === '/desk/messaggi',
          },
        ]
      : []),
    {
      id: 'assistant',
      to: '/desk/assistant',
      icon: SparkleIcon,
      label: m.assistant_title(),
      badge: inboxUnreadCount > 0 ? inboxUnreadCount : undefined,
      active: onAssistantPage,
    },
  ];

  const primaryIds = new Set(['overview', 'calendar', 'messages']);
  const secondaryZones = zones.filter((zone) => !primaryIds.has(zone.id));

  // Auto-grow the pill input upward up to 4 lines, then scroll inside the field.
  useLayoutEffect(() => {
    const field = textareaRef.current;
    if (!field || !onAssistantPage) return;
    field.style.height = 'auto';
    if (assistant.draft) {
      field.style.height = `${Math.min(field.scrollHeight, 96)}px`;
    }
  }, [assistant.draft, onAssistantPage]);

  function openPageSheet() {
    setNavOpen(true);
  }

  function handleDraftChange(next: string) {
    assistant.setDraft(next);
    if (onAssistantPage && activeTab === 'inbox' && next.length > 0) {
      void navigate({ to: '/desk/assistant', search: { tab: 'chat' }, replace: true });
    }
  }

  function submitFromPill() {
    if (assistant.busy || assistant.composerDisabled) return;
    const trimmed = assistant.draft.trim();
    if (!trimmed) return;
    if (activeTab === 'inbox') {
      void navigate({ to: '/desk/assistant', search: { tab: 'chat' }, replace: true });
    }
    assistant.handleComposerSubmit(trimmed);
  }

  const assistantTarget =
    assistant.backgroundStatus === 'idle' && inboxUnreadCount > 0
      ? { to: '/desk/assistant' as const, search: { tab: 'inbox' as const } }
      : { to: '/desk/assistant' as const };

  return (
    <>
      <nav aria-label={m.desk_zones()} className={PILL_CLASS}>
        {onAssistantPage ? (
          <>
            <button
              type="button"
              onClick={openPageSheet}
              aria-label={m.phone_nav_open({ page: currentLabel })}
              className="flex h-touch shrink-0 cursor-pointer items-center gap-xs rounded-full bg-muted px-sm text-label text-foreground transition-colors hover:bg-muted/80 focus-visible:outline focus-visible:outline-accent"
            >
              <SparkleIcon aria-hidden="true" className="size-icon" />
              <CaretUpIcon aria-hidden="true" className="size-icon-sm text-muted-foreground" />
            </button>
            <form
              className="flex min-w-0 flex-1 items-end gap-xs"
              onSubmit={(event) => {
                event.preventDefault();
                submitFromPill();
              }}
            >
              <textarea
                ref={textareaRef}
                rows={1}
                value={assistant.draft}
                disabled={assistant.composerDisabled}
                maxLength={300}
                placeholder={m.chat_placeholder()}
                aria-label={m.chat_placeholder()}
                onChange={(event) => handleDraftChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    submitFromPill();
                  }
                }}
                style={{ maxHeight: '6rem' }}
                className="min-h-touch min-w-0 flex-1 resize-none overflow-y-auto bg-transparent py-xs pl-2xs text-body text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-50"
              />
              {assistant.pcOffline ? (
                <button
                  type="button"
                  disabled
                  aria-label={m.phone_voice_pc_off_label()}
                  title={m.phone_voice_pc_off_label()}
                  className={CIRCLE_BTN_CLASS}
                >
                  <MicrophoneSlashIcon aria-hidden="true" className="size-icon" />
                </button>
              ) : (
                <DeskVoice
                  renderTrigger={({ onClick, disabled }) => (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={onClick}
                      aria-label={m.phone_voice_start()}
                      className={CIRCLE_BTN_CLASS}
                    >
                      <MicrophoneIcon aria-hidden="true" className="size-icon" />
                    </button>
                  )}
                />
              )}
              {assistant.busy ? (
                <button
                  type="button"
                  onClick={assistant.handleStop}
                  aria-label={m.chat_stop()}
                  className="flex size-touch shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline focus-visible:outline-accent"
                >
                  <SquareIcon aria-hidden="true" weight="fill" className="size-icon-sm" />
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={assistant.composerDisabled || !assistant.draft.trim()}
                  aria-label={m.chat_send()}
                  className="flex size-touch shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-40"
                >
                  <ArrowUpIcon aria-hidden="true" className="size-icon" />
                </button>
              )}
            </form>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={openPageSheet}
              aria-label={m.phone_nav_open({ page: currentLabel })}
              className="flex h-touch min-w-0 cursor-pointer items-center gap-xs rounded-full bg-muted pr-sm pl-sm text-body font-semibold text-foreground transition-colors hover:bg-muted/80 focus-visible:outline focus-visible:outline-accent"
            >
              <CurrentIcon aria-hidden="true" className="size-icon shrink-0" />
              <span className="truncate">{currentLabel}</span>
              <CaretUpIcon aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
            </button>
            <span aria-hidden="true" className="flex-1" />
            <Link
              to={assistantTarget.to}
              search={assistantTarget.search}
              className={`flex h-touch shrink-0 items-center gap-xs rounded-full px-md text-label transition-colors focus-visible:outline focus-visible:outline-accent ${
                assistant.backgroundStatus === 'idle'
                  ? 'text-foreground hover:bg-muted'
                  : 'bg-muted text-foreground hover:bg-muted/80'
              }`}
            >
              {assistant.backgroundStatus === 'streaming' ? (
                <>
                  <CircleNotchIcon
                    aria-hidden="true"
                    className={`size-icon shrink-0 ${reduced ? '' : 'animate-spin motion-reduce:animate-none'}`}
                  />
                  <span>{m.phone_assistant_running()}</span>
                </>
              ) : assistant.backgroundStatus === 'ready' ? (
                <>
                  <SparkleIcon aria-hidden="true" className="size-icon shrink-0 text-primary" />
                  <span>{m.phone_assistant_ready()}</span>
                </>
              ) : (
                <>
                  <SparkleIcon aria-hidden="true" className="size-icon shrink-0" />
                  <span>{m.chat_title()}</span>
                  {inboxUnreadCount > 0 && (
                    <span className="inline-flex min-w-md items-center justify-center rounded-full bg-primary px-2xs text-caption font-semibold text-primary-foreground tabular-nums">
                      {inboxUnreadCount}
                    </span>
                  )}
                </>
              )}
            </Link>
          </>
        )}
      </nav>

      <Sheet open={navOpen} onOpenChange={setNavOpen} side="bottom" title={m.phone_nav_title()}>
        <div className="flex flex-col gap-2xs">
          {primaryItems.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.id}
                to={item.to}
                params={item.params}
                onClick={() => setNavOpen(false)}
                className={`flex min-h-touch items-center gap-md rounded-lg px-md text-body transition-colors focus-visible:outline focus-visible:outline-accent ${
                  item.active ? 'bg-muted font-semibold text-foreground' : 'text-foreground hover:bg-muted/60'
                }`}
              >
                <Icon aria-hidden="true" className="size-icon shrink-0" />
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.badge !== undefined && (
                  <span className="text-caption font-medium text-muted-foreground tabular-nums">{item.badge}</span>
                )}
              </Link>
            );
          })}

          {secondaryZones.length > 0 && (
            <>
              <div aria-hidden="true" className="my-xs border-t border-border" />
              {secondaryZones.map((zone) => {
                const Icon = zone.icon;
                const active = currentZone?.id === zone.id && !onAssistantPage;
                return (
                  <Link
                    key={zone.id}
                    to={zone.path}
                    params={zone.params}
                    onClick={() => setNavOpen(false)}
                    className={`flex min-h-touch items-center gap-md rounded-lg px-md text-body transition-colors focus-visible:outline focus-visible:outline-accent ${
                      active
                        ? 'bg-muted font-semibold text-foreground'
                        : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                    }`}
                  >
                    <Icon aria-hidden="true" className="size-icon shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{zone.label()}</span>
                  </Link>
                );
              })}
            </>
          )}
        </div>
      </Sheet>
    </>
  );
}
