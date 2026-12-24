/**
 * The extension only ever talks to this machine. The API key it sends is a
 * bearer credential, and the daemon's API is plain HTTP, so a URL that left
 * the machine would hand the key to whoever answered.
 *
 * Accepted: http(s)://127.x.x.x, http(s)://[::1] and http(s)://localhost (which
 * is rewritten to 127.0.0.1, so no name lookup is involved), with an optional
 * port and nothing else: no user, no path, no query, no fragment.
 */
export const DEFAULT_API_PORT = 8475;
export const DEFAULT_DASHBOARD_PORT = 8473;
export const DEFAULT_API_URL = 'http://127.0.0.1:' + DEFAULT_API_PORT;
export const DEFAULT_DASHBOARD_URL = 'http://127.0.0.1:' + DEFAULT_DASHBOARD_PORT;

export type LoopbackUrl =
  | { ok: true; url: string; protocol: 'http:' | 'https:'; host: string; port: number }
  | { ok: false; reason: string };

const IPV4_LOOPBACK = new RegExp('^127[.]([0-9]{1,3})[.]([0-9]{1,3})[.]([0-9]{1,3})$');

function loopbackHost(hostname: string): string | undefined {
  const host = hostname.toLowerCase();
  if (host === 'localhost') return '127.0.0.1';
  if (host === '[::1]') return '[::1]';
  const match = IPV4_LOOPBACK.exec(host);
  if (match === null) return undefined;
  const octets = match.slice(1).map(Number);
  return octets.every((octet) => octet <= 255) ? host : undefined;
}

export function loopbackUrl(input: unknown, defaultPort: number): LoopbackUrl {
  if (typeof input !== 'string' || input.trim() === '') return { ok: false, reason: 'No URL given.' };
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    return { ok: false, reason: 'Not a URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Use http:// or https://.' };
  }
  if (parsed.username !== '' || parsed.password !== '') return { ok: false, reason: 'No user name or password in the URL.' };
  if ((parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search !== '' || parsed.hash !== '') {
    return { ok: false, reason: 'Give only the address and port, with no path.' };
  }
  const host = loopbackHost(parsed.hostname);
  if (host === undefined) {
    return { ok: false, reason: 'Only this machine (127.0.0.1, ::1 or localhost) is allowed: the API key must not leave it.' };
  }
  const port = parsed.port === '' ? defaultPort : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: 'The port must be 1 to 65535.' };
  return { ok: true, url: parsed.protocol + '//' + host + ':' + port, protocol: parsed.protocol, host, port };
}
