import { HINT_FREE_TOKEN } from '../../../../scripts/private-scanner.ts';

export const SECRET_PLACEHOLDER = '[nascosto]';

// Reuses HINT_FREE_TOKEN from scripts/private-scanner.ts. Other scanner rules (emails, home paths,
// Italian phone numbers, LAN hosts) are intentionally NOT reused here because assistant reads need
// addresses, paths, dates, prices and phone numbers to stay readable for the model.
const knownTokenRe = new RegExp(HINT_FREE_TOKEN.source, 'g');

const privateKeyBlockRe =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g;

const secretKeyNames = new Set([
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'secret',
  'clientsecret',
  'appsecret',
  'apikey',
  'token',
  'accesstoken',
  'refreshtoken',
  'authtoken',
  'bottoken',
  'privatekey',
  'bearertoken',
]);

const quotedAssignmentRe =
  /(["'])(password|passwd|pwd|passphrase|secret|client[_-]?secret|app[_-]?secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|bot[_-]?token|private[_-]?key|bearer[_-]?token|token)\1(\s*[:=]\s*)(["'])(?!\[nascosto\]\4)[^"']*\4/gi;

const strictAssignmentRe =
  /(?<![\p{L}\p{N}_])(password|passwd|pwd|passphrase|client[_-]?secret|app[_-]?secret|api[_ -]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|bot[_-]?token|private[_-]?key)(\s*[:=]\s*)(["']?)([^\s"',;)\]]+)\3/giu;

const looseAssignmentRe = /(?<![\p{L}\p{N}_])(token|secret)(\s*[:=]\s*)(["']?)([^\s"',;)\]]+)\3/giu;

const cardCandidateRe = /(?<![\dA-Za-z+])(?:\d[ -]?){12,18}\d(?![\dA-Za-z])/g;

const otpForwardRe =
  /(?<![\p{L}\p{N}])((?:codice\s+(?:di\s+(?:verifica|sicurezza|accesso|conferma|attivazione)|monouso|temporaneo|otp|2fa|mfa)|verification\s+code|one[- ]time(?:\s+(?:password|code))?|security\s+code|passcode|pin(?:\s+(?:temporaneo|di\s+(?:accesso|sicurezza)|dispositivo))?)\s*(?:[:=]|è|is)\s*|(?:otp|2fa|mfa)(?:\s+code)?(?:\s*(?:[:=]|è|is)\s*|\s+))(\d{4,8})(?!\d|\s*(?:€|euro\b|eur\b|km\b|cm\b|mm\b|kg\b|g\b|%|ore\b|min\b))/giu;

const otpReverseRe =
  /(?<![\dA-Za-z])(\d{4,8})(\s+(?:è|is)\s+(?:il\s+(?:tuo\s+)?)?(?:codice\s+(?:di\s+(?:verifica|sicurezza|accesso|conferma|attivazione)|monouso|temporaneo|otp|2fa|mfa)|otp|2fa|mfa|verification\s+code|one[- ]time(?:\s+(?:password|code))?|security\s+code|passcode))(?![\p{L}\p{N}])/giu;

function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  // 13-digit non-Visa sequences are far more likely to be Unix ms timestamps (e.g. 1735480000003).
  if (digits.length === 13 && !digits.startsWith('4')) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

function splitTrailingPunctuation(raw: string): [value: string, trailing: string] {
  const match = /^(.+?)([.,;:!?]+)$/.exec(raw);
  return match ? [match[1] ?? raw, match[2] ?? ''] : [raw, ''];
}

function looksLikeSecretToken(value: string): boolean {
  if (value.length >= 16) return true;
  if (value.length < 6) return false;
  return /[\d_+\-/.]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value));
}

function isSecretKey(key: string): boolean {
  return secretKeyNames.has(key.toLowerCase().replace(/[_-]/g, ''));
}

/** Masks secrets (private keys, known tokens, credential assignments, Luhn cards, OTP/PIN) while keeping prose readable. */
export function maskSecrets(text: string): string {
  if (!text) return text;
  let out = text.replace(privateKeyBlockRe, SECRET_PLACEHOLDER);
  out = out.replace(knownTokenRe, (match) =>
    /^Bearer\s+/i.test(match) ? match.replace(/\S+$/, SECRET_PLACEHOLDER) : SECRET_PLACEHOLDER,
  );
  out = out.replace(quotedAssignmentRe, `$1$2$1$3$4${SECRET_PLACEHOLDER}$4`);
  out = out.replace(strictAssignmentRe, (match, label: string, sep: string, quote: string, raw: string) => {
    const [value, trailing] = quote ? [raw, ''] : splitTrailingPunctuation(raw);
    if (!value || value === SECRET_PLACEHOLDER) return match;
    return `${label}${sep}${quote}${SECRET_PLACEHOLDER}${quote}${trailing}`;
  });
  out = out.replace(looseAssignmentRe, (match, label: string, sep: string, quote: string, raw: string) => {
    const [value, trailing] = quote ? [raw, ''] : splitTrailingPunctuation(raw);
    if (!value || value === SECRET_PLACEHOLDER) return match;
    if (!sep.includes('=') && !quote && !looksLikeSecretToken(value)) return match;
    return `${label}${sep}${quote}${SECRET_PLACEHOLDER}${quote}${trailing}`;
  });
  out = out.replace(cardCandidateRe, (match) => (passesLuhn(match.replace(/[ -]/g, '')) ? SECRET_PLACEHOLDER : match));
  out = out.replace(otpForwardRe, `$1${SECRET_PLACEHOLDER}`);
  out = out.replace(otpReverseRe, `${SECRET_PLACEHOLDER}$2`);
  return out;
}

/** Serializes a tool result to valid JSON with secret keys and string values masked before truncation. */
export function stringifyMasked(value: unknown): string | undefined {
  return JSON.stringify(value, (key, val: unknown) => {
    if (typeof val !== 'string') return val;
    if (key && isSecretKey(key) && val.length > 0 && val !== SECRET_PLACEHOLDER) return SECRET_PLACEHOLDER;
    return maskSecrets(val);
  });
}
