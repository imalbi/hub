import { useSyncExternalStore } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Switch } from '../components/ui/switch.tsx';
import { toast } from '../components/ui/toast-stack.tsx';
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

/** Per-device Web Push opt-in control rendered inside /chat (off by default). */
export function ChatPushControl() {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const supported = useSyncExternalStore(noopSubscribe, isWebPushSupported, () => false);

  const statusQuery = useQuery(trpc.push.status.queryOptions(undefined, { enabled: supported }));
  const publicKeyQuery = useQuery(
    trpc.push.publicKey.queryOptions(undefined, {
      enabled: supported && Boolean(statusQuery.data?.device),
    }),
  );
  const subscribeMutation = useMutation(trpc.push.subscribe.mutationOptions());
  const unsubscribeMutation = useMutation(trpc.push.unsubscribe.mutationOptions());

  if (!supported) {
    return (
      <div className="flex shrink-0 items-center justify-end px-md pb-xs">
        <p className="text-caption text-muted-foreground">{m.push_ios_home_note()}</p>
      </div>
    );
  }

  if (statusQuery.data === undefined) return null;

  if (!statusQuery.data.device) {
    return (
      <div className="flex shrink-0 items-center justify-end px-md pb-xs">
        <p className="text-caption text-muted-foreground">{m.push_device_only()}</p>
      </div>
    );
  }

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
        await navigator.serviceWorker.register('/chat-sw.js', { scope: '/chat' });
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
      const registration = await navigator.serviceWorker.getRegistration('/chat');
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

  return (
    <div className="flex shrink-0 items-center justify-end px-md pb-xs">
      <Switch
        size="sm"
        labelPosition="start"
        label={m.push_label()}
        checked={statusQuery.data.subscribed}
        disabled={subscribeMutation.isPending || unsubscribeMutation.isPending}
        onCheckedChange={handleCheckedChange}
      />
    </div>
  );
}
