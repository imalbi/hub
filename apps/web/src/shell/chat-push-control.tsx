import { useId, useSyncExternalStore } from 'react';
import { CaretDownIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MenuPanel, type MenuPanelTriggerProps } from '../components/ui/menu-panel.tsx';
import { Switch } from '../components/ui/switch.tsx';
import { toast } from '../components/ui/toast-stack.tsx';
import { useInteractionReducedMotion } from '../components/ui/ui-interaction-motion.ts';
import { useTRPC, useTRPCClient } from '../lib/trpc.ts';
import { m } from '../paraglide/messages.js';

function noopSubscribe(): () => void {
  return () => {};
}

function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    Boolean(window.PushManager) &&
    typeof Notification !== 'undefined'
  );
}

function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = `${base64Url}${padding}`.replaceAll('-', '+').replaceAll('_', '/');
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function createHubTrigger(reduced: boolean) {
  return function renderHubTrigger({ ref, open, toggle, ariaProps }: MenuPanelTriggerProps) {
    return (
      <h1 className="m-0 flex">
        <button
          ref={ref}
          type="button"
          onClick={toggle}
          {...ariaProps}
          className="inline-flex h-touch cursor-pointer items-center gap-2xs rounded-md pr-xs text-label text-foreground focus-visible:outline focus-visible:outline-accent"
        >
          <span>{m.chat_title()}</span>
          <CaretDownIcon
            aria-hidden="true"
            className="size-icon-sm"
            style={{
              transform: open ? 'rotate(180deg)' : 'none',
              transition: reduced ? 'none' : 'transform 300ms cubic-bezier(0.16,1,0.3,1)',
            }}
          />
        </button>
      </h1>
    );
  };
}

/** Hub header menu trigger and Web Push opt-in panel for /chat (off by default). */
export function ChatHubMenu() {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const reduced = useInteractionReducedMotion();
  const descId = useId();
  const supported = useSyncExternalStore(noopSubscribe, isWebPushSupported, () => false);

  const statusQuery = useQuery(trpc.push.status.queryOptions(undefined, { enabled: supported }));
  const publicKeyQuery = useQuery(
    trpc.push.publicKey.queryOptions(undefined, {
      enabled: supported && Boolean(statusQuery.data?.device),
    }),
  );
  const subscribeMutation = useMutation(trpc.push.subscribe.mutationOptions());
  const unsubscribeMutation = useMutation(trpc.push.unsubscribe.mutationOptions());

  async function handleCheckedChange(next: boolean): Promise<void> {
    if (next) {
      try {
        // Request notification permission directly on the user gesture before async network/worker calls.
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          toast.error(m.push_permission_denied());
          return;
        }
        const vapidKey = publicKeyQuery.data?.publicKey ?? (await client.push.publicKey.query()).publicKey;
        await navigator.serviceWorker.register('/chat-sw.js', { scope: '/desk' });
        const registration = await navigator.serviceWorker.ready;
        const existing = await registration.pushManager.getSubscription();
        const subscription =
          existing ??
          (await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(vapidKey),
          }));
        const p256dh = subscription.getKey('p256dh');
        const auth = subscription.getKey('auth');
        if (!p256dh || !auth) {
          throw new Error('Missing push subscription encryption keys');
        }
        await subscribeMutation.mutateAsync({
          endpoint: subscription.endpoint,
          keys: {
            p256dh: arrayBufferToBase64Url(p256dh),
            auth: arrayBufferToBase64Url(auth),
          },
        });
        await queryClient.invalidateQueries({ queryKey: trpc.push.status.queryKey() });
      } catch {
        toast.error(m.push_subscribe_error());
      }
      return;
    }

    try {
      const registration = await navigator.serviceWorker.getRegistration('/desk');
      const subscription = await registration?.pushManager.getSubscription();
      const endpoint = subscription?.endpoint;
      if (subscription) {
        await subscription.unsubscribe();
      }
      await unsubscribeMutation.mutateAsync(endpoint ? { endpoint } : {});
      await queryClient.invalidateQueries({ queryKey: trpc.push.status.queryKey() });
    } catch {
      toast.error(m.push_unsubscribe_error());
    }
  }

  let body: React.ReactNode;
  if (!supported) {
    body = (
      <>
        <p className="text-label text-foreground">{m.push_label()}</p>
        <p className="text-caption text-muted-foreground">{m.push_ios_home_note()}</p>
      </>
    );
  } else if (statusQuery.isError) {
    body = (
      <>
        <p className="text-label text-foreground">{m.push_label()}</p>
        <p className="text-caption text-muted-foreground">{m.push_status_error()}</p>
      </>
    );
  } else if (statusQuery.data === undefined) {
    body = (
      <>
        <p className="text-label text-foreground">{m.push_label()}</p>
        <p className="text-caption text-muted-foreground">{m.tile_loading()}</p>
      </>
    );
  } else if (!statusQuery.data.device) {
    body = (
      <>
        <p className="text-label text-foreground">{m.push_label()}</p>
        <p className="text-caption text-muted-foreground">{m.push_device_only()}</p>
      </>
    );
  } else {
    body = (
      <>
        <Switch
          labelPosition="start"
          label={m.push_label()}
          className="w-full"
          aria-describedby={descId}
          checked={statusQuery.data.subscribed}
          disabled={subscribeMutation.isPending || unsubscribeMutation.isPending}
          onCheckedChange={handleCheckedChange}
        />
        <p id={descId} className="text-caption text-muted-foreground">
          {m.push_description()}
        </p>
      </>
    );
  }

  return (
    <MenuPanel label={m.chat_menu_label()} align="start" minWidthRem={16.5} trigger={createHubTrigger(reduced)}>
      <div className="flex flex-col gap-2xs px-sm py-xs">{body}</div>
    </MenuPanel>
  );
}
