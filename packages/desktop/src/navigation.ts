/**
 * Where the window may go, and which links may leave for the system browser.
 *
 * The window shows one thing: the daemon's dashboard on 127.0.0.1 at the
 * workspace's port. Every navigation and redirect is checked against that
 * exact origin, so a link in command output cannot take the window (and the
 * session cookie the dashboard set) anywhere else. localhost is refused even
 * though the dashboard answers to it: one spelling, one origin, nothing a DNS
 * or hosts-file change can redirect.
 *
 * SAML (Month 8): when the workspace's config has saml.enabled, the window may
 * also go to exactly one more origin, the https origin of the IdP's sign-in
 * URL, so a team member can sign in there and be posted back to the
 * dashboard. Nothing else on the web is reachable from the window.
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

/**
 * True for http://127.0.0.1:<port>/... with no credentials in the URL, and,
 * when idpOrigin is given (from samlIdpOrigin), for that exact https origin.
 */
export function isAllowedNavigation(raw: unknown, port: number, idpOrigin?: string): boolean {
  if (!validPort(port)) return false;
  const url = parse(raw);
  if (url === undefined) return false;
  if (idpOrigin !== undefined && url.protocol === 'https:' && url.origin === idpOrigin) {
    return url.username === '' && url.password === '';
  }
  if (url.protocol !== 'http:') return false;
  if (url.hostname !== DASHBOARD_HOST) return false;
  if (url.port !== String(port)) return false;
  if (url.username !== '' || url.password !== '') return false;
  return url.origin === dashboardOrigin(port);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The https origin of a sign-in URL, or undefined (http, credentials, not a URL). */
function httpsOrigin(raw: unknown): string | undefined {
  const url = parse(raw);
  if (url === undefined || url.protocol !== 'https:' || url.hostname === '') return undefined;
  if (url.username !== '' || url.password !== '') return undefined;
  return url.origin;
}

const REDIRECT_BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';
const ATTRIBUTE = new RegExp('(Binding|Location)[ ]*=[ ]*("[^"]*"|' + "'[^']*')", 'g');

/** The HTTP-Redirect SingleSignOnService Location in IdP metadata, as the daemon reads it. */
export function metadataEntryPoint(xml: string): string | undefined {
  let at = 0;
  for (;;) {
    const start = xml.indexOf('SingleSignOnService', at);
    if (start === -1) return undefined;
    const end = xml.indexOf('>', start);
    if (end === -1) return undefined;
    const tag = xml.slice(start, end);
    let binding: string | undefined;
    let location: string | undefined;
    for (const match of tag.matchAll(ATTRIBUTE)) {
      const value = (match[2] ?? '').slice(1, -1).replace(/&amp;/g, '&');
      if (match[1] === 'Binding') binding = value;
      else location = value;
    }
    if (binding === REDIRECT_BINDING && location !== undefined) return location;
    at = end;
  }
}

const MAX_METADATA_BYTES = 1024 * 1024;

/**
 * The one extra origin the window may visit: the IdP's, and only while the
 * workspace's vigyl.config.json has saml.enabled. `config` is the parsed
 * file; readFile reads saml.idp.metadata_file (it must be an absolute path).
 */
export function samlIdpOrigin(config: unknown, readFile: (file: string) => string | undefined): string | undefined {
  const saml = record(record(config)?.['saml']);
  if (saml === undefined || saml['enabled'] !== true) return undefined;
  const idp = record(saml['idp']);
  if (idp === undefined) return undefined;
  if (typeof idp['entry_point'] === 'string') return httpsOrigin(idp['entry_point']);
  const file = idp['metadata_file'];
  if (typeof file !== 'string' || (!file.startsWith('/') && !/^[A-Za-z]:/.test(file))) return undefined;
  let xml: string | undefined;
  try {
    xml = readFile(file);
  } catch {
    return undefined;
  }
  if (xml === undefined || xml.length > MAX_METADATA_BYTES) return undefined;
  const entry = metadataEntryPoint(xml);
  return entry === undefined ? undefined : httpsOrigin(entry);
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
