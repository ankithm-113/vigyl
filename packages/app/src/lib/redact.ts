/**
 * Redaction for text that leaves the app's own screens: notification text,
 * which Android shows in the shade, on the lock screen and on a paired watch.
 *
 * The daemon already scrubs its logs (packages/daemon/src/logger.ts); these
 * are the same token shapes plus the usual ways a secret appears on a command
 * line (key=value, --password value, a Bearer header, user:pass@ in a URL).
 * It errs towards hiding: a notification that shows "[REDACTED]" for a word
 * that was not a secret costs nothing; one that shows a real key does.
 *
 * Patterns are built from strings without backslashes: escape sequences do not
 * survive saving in this repo.
 */

export const REDACTED = '[REDACTED]';

const SQ = String.fromCharCode(39);
const DQ = String.fromCharCode(34);
/** A value: quoted, or a run up to a space or a shell separator. */
const VALUE = '(' + DQ + '[^' + DQ + ']*' + DQ + '|' + SQ + '[^' + SQ + ']*' + SQ + '|[^ ,;&|]+)';
const NAMES = 'password|passwd|pwd|passphrase|token|secret|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?|auth';

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // The daemon's own token shapes first, so no later rule sees half a token.
  [new RegExp('(xox[a-z]|xapp)-[A-Za-z0-9-]{6,}', 'g'), '$1-' + REDACTED],
  [new RegExp('whsec_[0-9a-fA-F]{16,}', 'g'), 'whsec_' + REDACTED],
  [new RegExp('sk-ant-[A-Za-z0-9_-]{8,}', 'g'), 'sk-ant-' + REDACTED],
  [new RegExp('sk-(proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}', 'g'), 'sk-' + REDACTED],
  [new RegExp('[0-9]{6,12}:[A-Za-z0-9_-]{30,}', 'g'), REDACTED],
  [new RegExp('(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}', 'g'), '$1_' + REDACTED],
  [new RegExp('github_pat_[A-Za-z0-9_]{20,}', 'g'), 'github_pat_' + REDACTED],
  [new RegExp('glpat-[A-Za-z0-9_-]{16,}', 'g'), 'glpat-' + REDACTED],
  [new RegExp('(AKIA|ASIA)[A-Z0-9]{16}', 'g'), '$1' + REDACTED],
  [new RegExp('eyJ[A-Za-z0-9_-]{8,}[.][A-Za-z0-9_-]{8,}[.][A-Za-z0-9_-]{8,}', 'g'), REDACTED],
  // Authorization headers.
  [new RegExp('(bearer|basic|token) +[A-Za-z0-9._~+/=-]{8,}', 'gi'), '$1 ' + REDACTED],
  // Credentials in a URL: scheme://user:pass@host.
  [new RegExp('://([^/:@ ]+):([^/@ ]+)@', 'g'), '://$1:' + REDACTED + '@'],
  // A flag followed by its value: --password hunter2, -token=abc.
  [new RegExp('(^|[^A-Za-z0-9])(--?(' + NAMES + '))( +|=)' + VALUE, 'gi'), '$1$2$4' + REDACTED],
  // NAME=value and name: value, including env-style PGPASSWORD=... and DB_TOKEN=...
  [new RegExp('([A-Za-z0-9_-]*(' + NAMES + ')[A-Za-z0-9_]*)( *[=:] *)' + VALUE, 'gi'), '$1$3' + REDACTED],
];

/** Every rule, in order. Pure. */
export function redactText(text: string): string {
  if (typeof text !== 'string' || text === '') return '';
  let out = text;
  for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
  return out;
}
