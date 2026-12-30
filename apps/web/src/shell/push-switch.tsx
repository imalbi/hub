import { useId, useState, useSyncExternalStore } from 'react';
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

async function subscribePush(
  publicKey: string | undefined,
  fetchPublicKey: () => Promise<string>,
  send: (input: { endpoint: string; keys: { p256dh: string; auth: string } }) => Promise<unknown>,
  onDone: () => Promise<unknown>,
  onDenied: () => void,
  onGranted: () => void,
  onError: () => void,
) {
  try {
    // Request notification permission directly on the user gesture before async network/worker calls.
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      onDenied();
      return;
    }
    onGranted();
    const vapidKey = publicKey ?? (await fetchPublicKey());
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
    await send({
      endpoint: subscription.endpoint,
      keys: {
        p256dh: arrayBufferToBase64Url(p256dh),
        auth: arrayBufferToBase64Url(auth),
      },
    });
    await onDone();
  } catch {
    onError();
  }
}

async function unsubscribePush(
  send: (input: { endpoint?: string }) => Promise<unknown>,
  onDone: () => Promise<unknown>,
  onError: () => void,
) {
  try {
    const registration = await navigator.serviceWorker.getRegistration('/desk');
    const subscription = await registration?.pushManager.getSubscription();
    const endpoint = subscription?.endpoint;
    if (subscription) {
      await subscription.unsubscribe();
    }
    await send(endpoint ? { endpoint } : {});
    await onDone();
  } catch {
    onError();
  }
}

/** This device's Web Push state and its switch. Call it before the switch shows: iOS asks for permission only within the tap. */
export function usePushNotifications() {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const [denied, setDenied] = useState(() => isWebPushSupported() && Notification.permission === 'denied');
  const supported = useSyncExternalStore(noopSubscribe, isWebPushSupported, () => false);

  const statusQuery = useQuery(
    trpc.push.status.queryOptions(undefined, { enabled: supported, meta: { inlineError: true } }),
  );
  const publicKeyQuery = useQuery(
    trpc.push.publicKey.queryOptions(undefined, {
      enabled: supported && Boolean(statusQuery.data?.device),
    }),
  );
  const subscribeMutation = useMutation(trpc.push.subscribe.mutationOptions({ meta: { inlineError: true } }));
  const unsubscribeMutation = useMutation(trpc.push.unsubscribe.mutationOptions({ meta: { inlineError: true } }));

  async function handleCheckedChange(next: boolean): Promise<void> {
    if (next) {
      await subscribePush(
        publicKeyQuery.data?.publicKey,
        async () => (await client.push.publicKey.query()).publicKey,
        (input) => subscribeMutation.mutateAsync(input),
        () => queryClient.invalidateQueries({ queryKey: trpc.push.status.queryKey() }),
        () => {
          setDenied(true);
          toast.error(m.push_permission_denied());
        },
        () => {
          setDenied(false);
        },
        () => {
          toast.error(m.push_subscribe_error());
        },
      );
      return;
    }

    await unsubscribePush(
      (input) => unsubscribeMutation.mutateAsync(input),
      () => queryClient.invalidateQueries({ queryKey: trpc.push.status.queryKey() }),
      () => {
        toast.error(m.push_unsubscribe_error());
      },
    );
  }

  return {
    supported,
    failed: statusQuery.isError,
    status: statusQuery.data,
    denied,
    pending: subscribeMutation.isPending || unsubscribeMutation.isPending,
    onCheckedChange: handleCheckedChange,
  };
}

export type PushNotifications = ReturnType<typeof usePushNotifications>;

/** The notifications switch, or the reason why this device cannot have it. */
export function PushSwitch({ push, labelPosition }: { push: PushNotifications; labelPosition?: 'start' | 'end' }) {
  const descId = useId();
  let body: React.ReactNode;
  if (!push.supported) {
    body = (
      <>
        <p className="text-label text-foreground">{m.push_label()}</p>
        <p className="text-caption text-muted-foreground">{m.push_ios_home_note()}</p>
      </>
    );
  } else if (push.failed) {
    body = (
      <>
        <p className="text-label text-foreground">{m.push_label()}</p>
        <p className="text-caption text-muted-foreground">{m.push_status_error()}</p>
      </>
    );
  } else if (push.status === undefined) {
    body = (
      <>
        <p className="text-label text-foreground">{m.push_label()}</p>
        <p className="text-caption text-muted-foreground">{m.tile_loading()}</p>
      </>
    );
  } else if (!push.status.device) {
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
          labelPosition={labelPosition}
          label={m.push_label()}
          className="w-full"
          aria-describedby={descId}
          checked={push.status.subscribed}
          disabled={push.pending}
          onCheckedChange={push.onCheckedChange}
        />
        <p id={descId} className="text-caption text-muted-foreground">
          {m.push_description()}
        </p>
        {push.denied && <p className="text-label text-danger">{m.push_permission_denied()}</p>}
      </>
    );
  }

  return body;
}
