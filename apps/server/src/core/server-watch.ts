import { readBatteryStatus, type BatteryStatus } from '../modules/health/battery.ts';
import type { Backup, BackupState } from './backup.ts';
import type { Inbox } from './inbox.ts';

const GIB = 1024 ** 3;
const HOUR_MS = 3_600_000;
const CHECK_MS = 600_000;

type Kind = 'battery' | 'heat' | 'disk' | 'copy';
type Item = { title: string; summary: string };
/** `false` is a good reading that ends the episode; `undefined` neither starts nor ends one. */
type Verdict = Item | false | undefined;

type Deps = {
  inbox: Pick<Inbox, 'write' | 'openKeys' | 'resolveByDedupeKey'>;
  readBattery: () => ReturnType<typeof readBatteryStatus>;
  readFreeDisk: () => Promise<number | undefined>;
  backup: Pick<Backup, 'state' | 'lastGood'>;
  /** Seconds since the server started. */
  uptime: () => number;
  now?: () => number;
  log: { warn: (details: object, message: string) => void };
};

const decimal = (value: number) => value.toLocaleString('it-IT', { maximumFractionDigits: 1 });

function judgeBattery(battery: BatteryStatus): Verdict {
  if (battery.level >= 35) return false;
  if (battery.level > 25 || battery.charging) return undefined;
  return {
    title: `Batteria del server al ${battery.level}%`,
    summary: 'Non si sta ricaricando. Controlla che sia collegato alla corrente.',
  };
}

function judgeHeat({ temperatureC }: BatteryStatus): Verdict {
  if (temperatureC <= 40) return false;
  if (temperatureC < 45) return undefined;
  return {
    title: `Il server è caldo: ${decimal(temperatureC)} °C`,
    summary: "Spostalo in un posto più fresco o scollegalo dal caricatore per un po'.",
  };
}

function judgeDisk(free: number): Verdict {
  if (free > 3 * GIB) return false;
  if (free >= 2 * GIB) return undefined;
  return {
    title: 'Spazio quasi finito sul server',
    // Rounded down: 1.99 GiB must not read as 2.
    summary: `Restano ${decimal(Math.floor((free / GIB) * 10) / 10)} GB liberi.`,
  };
}

function judgeCopy(state: BackupState, now: number, uptime: number, lastGood: number | undefined): Verdict {
  if (state.status === 'off') return undefined;
  if (state.status === 'never' && uptime <= 24 * 3600) return undefined;
  if (state.status === 'ok' && now - state.at <= 36 * HOUR_MS) return false;
  const at = state.status === 'ok' ? state.at : lastGood;
  return {
    title: 'La copia dei dati non è riuscita',
    summary:
      at === undefined
        ? "Non c'è ancora nessuna copia."
        : `L'ultima copia buona è del ${new Date(at).toLocaleDateString('it-IT', { day: 'numeric', month: 'long' })}.`,
  };
}

/** The real timer: unref'd so it never keeps the process alive; returns what stops it. */
const everyTenMinutes = (task: () => Promise<void>) => {
  const timer = setInterval(() => void task(), CHECK_MS);
  timer.unref();
  return () => clearInterval(timer);
};

/**
 * Says once per episode, in the Inbox, that the server needs a hand. An episode is open while its item has
 * no outcome, so a restart finds it in the database; a new one gets a new key. Pruning the Inbox (30 days)
 * makes a still open problem speak again.
 */
export function startServerWatch(deps: Deps, schedule = everyTenMinutes) {
  const now = deps.now ?? Date.now;
  const pending = new Set<Kind>();
  let copyReadAt = -Infinity;
  let running = false;

  function apply(kind: Kind, verdict: Verdict, checks: number) {
    const prefix = `server-watch:${kind}:`;
    const open = deps.inbox.openKeys('system').filter((key) => key.startsWith(prefix));
    const seen = pending.delete(kind);
    if (verdict === false) {
      for (const key of open) deps.inbox.resolveByDedupeKey('system', key, 'Rientrato');
    } else if (verdict && !open.length) {
      if (checks > 1 && !seen) pending.add(kind);
      else deps.inbox.write({ writer: 'system', ...verdict, link: '/desk/system', dedupeKey: `${prefix}${now()}` });
    }
  }

  async function guarded(name: string, task: () => Promise<void>) {
    try {
      await task();
    } catch (error) {
      deps.log.warn({ err: error, check: name }, 'Server watch check failed');
    }
  }

  async function check() {
    if (running) return;
    running = true;
    try {
      await guarded('battery', async () => {
        const battery = await deps.readBattery();
        apply('battery', battery && judgeBattery(battery), 2);
        apply('heat', battery && judgeHeat(battery), 2);
      });
      await guarded('disk', async () => {
        const free = await deps.readFreeDisk();
        apply('disk', free === undefined ? undefined : judgeDisk(free), 2);
      });
      // state() verifies every database, so it is not worth doing at each tick.
      if (now() - copyReadAt >= HOUR_MS) {
        copyReadAt = now();
        await guarded('copy', async () => {
          const state = await deps.backup.state();
          const lastGood = state.status === 'failed' ? await deps.backup.lastGood() : undefined;
          apply('copy', judgeCopy(state, now(), deps.uptime(), lastGood), 1);
        });
      }
    } finally {
      running = false;
    }
  }

  return { check, stop: schedule(check) };
}
