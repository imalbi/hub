import type { NodeRole } from './config-schema.ts';
import type { Run } from './exec.ts';
import type { DesktopNotification } from './node-protocol.ts';

export type DesktopNotifyLog = {
  warn: (obj: Record<string, unknown>, msg: string) => void;
};

/** Builds the role-aware desktop notifier: remote node link on primary, local notify-send and chime elsewhere. */
export function createDesktopNotify({
  role,
  run,
  chimePath,
  log,
  notifyRemote,
}: {
  role: NodeRole;
  run: Run;
  chimePath: string;
  log: DesktopNotifyLog;
  notifyRemote: (notification: DesktopNotification) => boolean;
}) {
  async function runCmd(bin: string, args: string[]) {
    try {
      const result = await run(bin, args);
      if (result.code !== 0)
        log.warn({ bin, code: result.code, stderr: result.stderr }, 'Desktop notification command failed');
    } catch {
      // Nobody awaits `notify`: a rejection here would be unhandled and stop the server.
      log.warn({ bin }, 'Desktop notification command failed');
    }
  }

  async function sendLocal({ title, body, sound }: DesktopNotification): Promise<void> {
    await Promise.all([
      runCmd('notify-send', ['--app-name', 'Hub', '--', title, body]),
      ...(sound ? [runCmd('pw-play', [chimePath])] : []),
    ]);
  }

  function notify(notification: DesktopNotification): boolean {
    if (role === 'primary') return notifyRemote(notification);
    void sendLocal(notification);
    return true;
  }

  return { notify, sendLocal };
}
