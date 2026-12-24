/**
 * vigyl:// links. A link can only ever pick which dashboard page to show.
 *
 * The guide's links (vigyl://command?cmd=..., vigyl://connect?...&token=...)
 * let any web page that can make the browser follow a link run a command or
 * plant a credential. Here a link carries no data at all: exactly three
 * spellings are accepted, nothing is read from the query, and anything else is
 * dropped. The comparison is against the raw string as well as the parsed URL,
 * so case tricks (VIGYL://OPEN), encoded slashes (%2F), doubled slashes and
 * trailing dots never reach a different page by normalising into an allowed one.
 */

export type DeepLinkTarget = 'home' | 'history' | 'terminal';

const ACCEPTED: ReadonlyMap<string, DeepLinkTarget> = new Map([
  ['vigyl://open', 'home'],
  ['vigyl://open/', 'home'],
  ['vigyl://open/history', 'history'],
  ['vigyl://open/terminal', 'terminal'],
]);

const MAX_LINK_LENGTH = 64;

/** Printable ASCII only, no spaces: anything else is refused before parsing. */
function printableAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 33 || code > 126) return false;
  }
  return true;
}

export function parseDeepLink(raw: unknown): DeepLinkTarget | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_LINK_LENGTH) return undefined;
  if (!printableAscii(raw)) return undefined;
  if (raw.includes('?') || raw.includes('#') || raw.includes('%') || raw.includes('@')) return undefined;

  const exact = ACCEPTED.get(raw);
  if (exact === undefined) return undefined;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'vigyl:' || url.hostname !== 'open' || url.port !== '') return undefined;
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined;
  const path = url.pathname === '' ? '/' : url.pathname;
  const fromUrl: DeepLinkTarget | undefined =
    path === '/' ? 'home' : path === '/history' ? 'history' : path === '/terminal' ? 'terminal' : undefined;
  // Both readings must agree; a disagreement means the parser saw something
  // the raw comparison did not, which is exactly the case to refuse.
  return fromUrl === exact ? exact : undefined;
}

/** The dashboard path a target opens. History is the dashboard's home page. */
export function targetPath(target: DeepLinkTarget): string {
  return target === 'terminal' ? '/terminal' : '/';
}

/**
 * What to write in the log for a refused link: the scheme, host and path,
 * never the query or fragment (that is where a token or a command would be),
 * capped and stripped to printable ASCII.
 */
export function describeRefusedLink(raw: unknown): string {
  if (typeof raw !== 'string') return '(not a string)';
  let cut = raw;
  for (const mark of ['?', '#']) {
    const at = cut.indexOf(mark);
    if (at >= 0) cut = cut.slice(0, at);
  }
  let safe = '';
  for (let i = 0; i < cut.length && safe.length < MAX_LINK_LENGTH; i++) {
    const code = cut.charCodeAt(i);
    safe += code >= 33 && code <= 126 ? cut[i] : '_';
  }
  const dropped = cut.length < raw.length ? ' (query/fragment dropped)' : '';
  return safe + (cut.length > MAX_LINK_LENGTH ? '...' : '') + dropped;
}

/**
 * The vigyl:// argument in a command line (Windows and Linux hand the link to
 * the second instance as argv). Only the first candidate is considered.
 */
export function deepLinkFromArgv(argv: readonly string[]): string | undefined {
  return argv.find((arg) => arg.toLowerCase().startsWith('vigyl:'));
}
