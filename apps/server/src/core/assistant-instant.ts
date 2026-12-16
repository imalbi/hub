export type InstantMatch = {
  path: string;
  args: Record<string, unknown>;
  reply: (ok: boolean) => string;
};

type InstantRule = {
  re: RegExp;
  path: string;
  args: (match: RegExpMatchArray) => Record<string, unknown> | undefined;
  reply: (match: RegExpMatchArray) => (ok: boolean) => string;
};

const failText = 'Non ci sono riuscito.';

function staticReply(okText: string): () => (ok: boolean) => string {
  return () => (ok) => (ok ? okText : failText);
}

function parsePercent(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < 1 || value > 100) return undefined;
  return value;
}

const rules: readonly InstantRule[] = [
  {
    re: /^alza(?: il)? volume$/,
    path: 'audio.stepVolume',
    args: () => ({ direction: 'up' }),
    reply: staticReply('Volume alzato.'),
  },
  {
    re: /^abbassa(?: il)? volume$/,
    path: 'audio.stepVolume',
    args: () => ({ direction: 'down' }),
    reply: staticReply('Volume abbassato.'),
  },
  {
    re: /^(?:(?:metti|imposta) )?(?:il )?volume (?:(?:al|a) )?(\d{1,3})(?:\s*(?:%|per\s*cento))?$/,
    path: 'audio.setVolume',
    args: (match) => {
      const percent = parsePercent(match[1]);
      return percent === undefined ? undefined : { value: percent / 100 };
    },
    reply: (match) => {
      const percent = parsePercent(match[1]);
      return (ok) => (ok && percent !== undefined ? `Volume al ${percent}%.` : failText);
    },
  },
  {
    re: /^(?:silenzia|muta|togli l'audio|riattiva l'audio|silenzia l'audio|muta l'audio)$/,
    path: 'audio.toggleMute',
    args: () => ({}),
    reply: staticReply('Fatto: audio silenziato o riattivato.'),
  },
  {
    re: /^(?:muta|silenzia|togli|riattiva)(?: il)? microfono$/,
    path: 'audio.toggleMicMute',
    args: () => ({}),
    reply: staticReply('Fatto: microfono silenziato o riattivato.'),
  },
  {
    re: /^(?:pausa|metti in pausa|riprendi|play|riproduci)$/,
    path: 'media.playPause',
    args: () => ({}),
    reply: staticReply('Fatto: play o pausa.'),
  },
  {
    re: /^(?:avanti|prossima(?: canzone| traccia)?|salta)$/,
    path: 'media.next',
    args: () => ({}),
    reply: staticReply('Traccia successiva.'),
  },
  {
    re: /^(?:indietro|precedente|(?:canzone|traccia) precedente)$/,
    path: 'media.previous',
    args: () => ({}),
    reply: staticReply('Traccia precedente.'),
  },
  {
    re: /^(?:blocca (?:lo schermo|il pc|il computer)|lock)$/,
    path: 'system.lock',
    args: () => ({}),
    reply: staticReply('Schermo bloccato.'),
  },
  {
    re: /^accendi (?:la luce|le luci)$/,
    path: 'hue.setPower',
    args: () => ({ on: true }),
    reply: staticReply('Luce accesa.'),
  },
  {
    re: /^spegni (?:la luce|le luci)$/,
    path: 'hue.setPower',
    args: () => ({ on: false }),
    reply: staticReply('Luce spenta.'),
  },
  {
    re: /^(?:(?:metti|imposta) )?(?:la )?(?:luce|luminosita) (?:(?:al|a) )?(\d{1,3})(?:\s*(?:%|per\s*cento))?$/,
    path: 'hue.setBrightness',
    args: (match) => {
      const percent = parsePercent(match[1]);
      return percent === undefined ? undefined : { percent };
    },
    reply: (match) => {
      const percent = parsePercent(match[1]);
      return (ok) => (ok && percent !== undefined ? `Luce al ${percent}%.` : failText);
    },
  },
];

function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replaceAll('\u2019', "'")
    .toLowerCase()
    .trim()
    .replace(/[.!?]+$/, '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/^(?:(?:hub|ok|per favore)(?:[\s,]+|$))+/, '')
    .trim();
}

/** Matches short, exact Italian sentences for instant registry execution without a model call. */
export function matchInstant(text: string): InstantMatch | undefined {
  const normalized = normalize(text);
  if (!normalized) return undefined;
  for (const rule of rules) {
    const match = normalized.match(rule.re);
    if (!match) continue;
    const args = rule.args(match);
    if (!args) continue;
    return {
      path: rule.path,
      args,
      reply: rule.reply(match),
    };
  }
  return undefined;
}
