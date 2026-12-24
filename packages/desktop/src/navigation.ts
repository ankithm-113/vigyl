/**
 * Where the window may go, and which links may leave for the system browser.
 *
 * The window shows one thing: the daemon's dashboard on 127.0.0.1 at the
 * workspace's port. Every navigation and redirect is checked against that
 * exact origin, so a link in command output cannot take the window (and the
 * session cookie the dashboard set) anywhere else. localhost is refused even
 * though the dashboard answers to it: one spelling, one origin, nothing a DNS
 * or hosts-file change can redirect.
 */

export const DASHBOARD_HOST = '127.0.0.1';

export function validPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function dashboardOrigin(port: number): string {
  if (!validPort(port)) throw new Error('Not a dashboard port: ' + String(port));
  return 'http://' + DASHBOARD_HOST + ':' + port;
}

function parse(raw: unknown): URL | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 8192) return undefined;
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

/** True only for http://127.0.0.1:<port>/... with no credentials in the URL. */
export function isAllowedNavigation(raw: unknown, port: number): boolean {
  if (!validPort(port)) return false;
  const url = parse(raw);
  if (url === undefined) return false;
  if (url.protocol !== 'http:') return false;
  if (url.hostname !== DASHBOARD_HOST) return false;
  if (url.port !== String(port)) return false;
  if (url.username !== '' || url.password !== '') return false;
  return url.origin === dashboardOrigin(port);
}

const GITHUB_REPO_PATH = '/ankithm-113/vigyl';
const VIGYL_HOSTS: ReadonlySet<string> = new Set(['vigyl.dev', 'www.vigyl.dev']);

export const RELEASES_URL = 'https://github.com/ankithm-113/vigyl/releases';

/**
 * The URL to hand to the system browser, or undefined. https only, no
 * credentials, no explicit port, and only this project's GitHub repository or
 * vigyl.dev. The returned value is the parsed URL's href, never the raw input.
 */
export function allowedExternalUrl(raw: unknown): string | undefined {
  const url = parse(raw);
  if (url === undefined) return undefined;
  if (url.protocol !== 'https:' || url.port !== '') return undefined;
  if (url.username !== '' || url.password !== '') return undefined;
  if (url.hostname === 'github.com') {
    const p = url.pathname;
    if (p === GITHUB_REPO_PATH || p.startsWith(GITHUB_REPO_PATH + '/')) return url.href;
    return undefined;
  }
  if (VIGYL_HOSTS.has(url.hostname)) return url.href;
  return undefined;
}

/** A login URL with the token replaced, for logs. The real one is never logged. */
export function maskToken(raw: string): string {
  const url = parse(raw);
  if (url === undefined) return '(unparseable)';
  if (url.searchParams.has('token')) url.searchParams.set('token', '***');
  return url.href;
}
