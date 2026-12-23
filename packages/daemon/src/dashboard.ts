/**
 * A local, read-only web dashboard of the command history.
 *
 * The Month 5 guide asked for an open HTTP API on :8473 with CORS and a
 * licence-key format check. That would hand every command and its output to
 * anything that could reach the port, so this is the opposite shape:
 *
 *   - bound to 127.0.0.1 only, never configurable. Remote use is an SSH tunnel.
 *   - a random token, written owner-only to .vigyl/dashboard.json, is traded
 *     once at /login for an HttpOnly session cookie, and the redirect takes the
 *     token out of the address bar.
 *   - the Host header must name loopback and this port, which is what stops a
 *     DNS-rebinding page in the browser from reading it.
 *   - the history and output pages: GET and HEAD only, no JavaScript, no CORS
 *     headers, a CSP that forbids scripts and forms. They cannot run, approve
 *     or change anything.
 *   - the terminal (/terminal, /api/terminal/*, Month 6) is the one part that
 *     runs commands. It has its own CSP allowing one same-origin script, and
 *     every POST to it also needs an exact Origin and the session's CSRF token.
 *     See dashboard-terminal.ts.
 *
 * It reads the history and output the daemon already keeps; it stores nothing
 * of its own beyond the token file.
 */
import { randomBytes, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { logger } from './logger';
import { isValidCommandId } from './log-store';
import type { HistoryEntry } from './history';
import {
  DASHBOARD_OWNER,
  OUTPUT_TAIL_BYTES,
  SECURITY_HEADERS,
  escapeHtml,
  renderableOutput,
} from './dashboard-shared';
import { TerminalController, type TerminalCommands, type TerminalOptions } from './dashboard-terminal';

export {
  DASHBOARD_OWNER,
  OUTPUT_TAIL_BYTES,
  SECURITY_HEADERS,
  TERMINAL_SECURITY_HEADERS,
  escapeHtml,
  renderableOutput,
} from './dashboard-shared';

/** The only address this server ever binds. */
export const DASHBOARD_HOST = '127.0.0.1';
export const DASHBOARD_FILENAME = 'dashboard.json';
const SESSION_COOKIE = 'vigyl_dashboard';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 50;
const HISTORY_LIMIT = 100;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 10;
const LOGIN_LOCKOUT_MS = 60_000;

const NL = String.fromCharCode(10);

/** One history row, with whoever sent it. */
export interface DashboardCommand {
  owner: string;
  entry: HistoryEntry;
}

/** What the dashboard reads. The daemon provides it; tests provide fakes. */
export interface DashboardSource {
  recentCommands(limit: number): readonly DashboardCommand[];
  readLog(commandId: string): { text: string } | undefined;
  /** Devices on file, so a row can show "my phone" instead of an id. */
  devices?(): ReadonlyArray<{ deviceId: string; label?: string }>;
  /**
   * The daemon calls behind the terminal page. Without them there is no
   * terminal: its routes answer 404 and the history page does not link it.
   */
  terminal?: TerminalCommands;
}

export interface DashboardOptions {
  /** 0 picks a free port (tests). */
  port: number;
  /** Where the token file goes: the workspace's .vigyl directory. */
  stateDir: string;
  source: DashboardSource;
  /**
   * Serve the terminal (when the source has the daemon calls). Default true.
   * Not in config.ts yet; a `dashboard.terminal` key can be wired to this.
   */
  terminal?: boolean;
  /** Rate limit and clock for the terminal (tests). */
  terminalOptions?: TerminalOptions;
}

export interface DashboardTokenFile {
  port: number;
  token: string;
  pid: number;
  startedAt: number;
}

export function dashboardTokenPath(stateDir: string): string {
  return path.join(stateDir, DASHBOARD_FILENAME);
}

/** The token file, or undefined if there is none or it is not ours. */
export function readDashboardToken(stateDir: string): DashboardTokenFile | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(dashboardTokenPath(stateDir), 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const record = parsed as Partial<DashboardTokenFile>;
    if (
      typeof record.port !== 'number' ||
      typeof record.token !== 'string' ||
      typeof record.pid !== 'number' ||
      record.token === ''
    ) {
      return undefined;
    }
    return {
      port: record.port,
      token: record.token,
      pid: record.pid,
      startedAt: typeof record.startedAt === 'number' ? record.startedAt : 0,
    };
  } catch {
    return undefined;
  }
}

function formatTime(at: number): string {
  const iso = new Date(at).toISOString();
  return iso.slice(0, 10) + ' ' + iso.slice(11, 19) + ' UTC';
}

function senderName(owner: string, devices: ReadonlyArray<{ deviceId: string; label?: string }>): string {
  if (owner === DASHBOARD_OWNER) return 'this computer (dashboard)';
  if (/^-?[0-9]+$/.test(owner)) return 'Telegram chat ' + owner;
  const device = devices.find((d) => d.deviceId === owner);
  if (device?.label !== undefined && device.label !== '') return device.label;
  return 'device ' + owner.slice(0, 8);
}

const STYLE = [
  'html,body{background:#000;color:#fff;margin:0}',
  'body{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14px;line-height:1.45;padding:16px;max-width:960px}',
  'h1{font-size:18px;margin:0 0 4px}',
  'p.note{color:#aaa;margin:0 0 16px}',
  'a{color:#fff}',
  '.row{border-top:1px solid #444;padding:10px 0;overflow-wrap:anywhere}',
  '.meta{color:#aaa}',
  'pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:0}',
].join('');

function page(title: string, body: string): string {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>' + escapeHtml(title) + '</title>',
    '<style>' + STYLE + '</style>',
    '</head><body>',
    body,
    '</body></html>',
    '',
  ].join(NL);
}

export function renderHistoryPage(source: DashboardSource, terminalLink = false): string {
  const devices = source.devices?.() ?? [];
  const rows = [...source.recentCommands(HISTORY_LIMIT)]
    .sort((a, b) => b.entry.at - a.entry.at)
    .slice(0, HISTORY_LIMIT);

  const items = rows.map(({ owner, entry }) => {
    const lines = [
      '<div class="row">',
      '<div class="meta">' + escapeHtml(formatTime(entry.at)) + ' &middot; ' + escapeHtml(senderName(owner, devices)) + '</div>',
      '<div>' + escapeHtml(entry.userMessage) + '</div>',
    ];
    if (entry.command !== undefined) lines.push('<pre>$ ' + escapeHtml(entry.command) + '</pre>');
    const facts = [
      'status: ' + escapeHtml(entry.status),
      'exit: ' + (entry.exitCode === undefined ? '-' : escapeHtml(entry.exitCode)),
      'attempts: ' + (entry.attempts === undefined ? '-' : escapeHtml(entry.attempts)),
    ];
    if (entry.commandId !== undefined && isValidCommandId(entry.commandId)) {
      facts.push('<a href="/command/' + escapeHtml(entry.commandId) + '">output</a>');
    }
    lines.push('<div class="meta">' + facts.join(' &middot; ') + '</div>', '</div>');
    return lines.join('');
  });

  const body = [
    '<h1>Vigyl command history</h1>',
    '<p class="note">Read-only. Newest first, up to ' + HISTORY_LIMIT + '.</p>',
    terminalLink ? '<p><a href="/terminal">Open the terminal &rarr;</a></p>' : '',
    items.length === 0 ? '<p>No commands yet.</p>' : items.join(NL),
  ].join(NL);
  return page('Vigyl history', body);
}

export function renderCommandPage(source: DashboardSource, commandId: string): string | undefined {
  const log = source.readLog(commandId);
  if (log === undefined) return undefined;
  const output = renderableOutput(log.text);
  const body = [
    '<p><a href="/">&larr; history</a></p>',
    '<h1>Output ' + escapeHtml(commandId) + '</h1>',
    output.truncated ? '<p class="note">Showing the last ' + OUTPUT_TAIL_BYTES / 1024 + ' KB.</p>' : '',
    '<pre>' + escapeHtml(output.text) + '</pre>',
  ].join(NL);
  return page('Vigyl output ' + commandId, body);
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (header === undefined) return cookies;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    cookies.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return cookies;
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'utf-8');
  const b = Buffer.from(expected, 'utf-8');
  // timingSafeEqual needs equal lengths; the token's length is not a secret.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Write the token file atomically and owner-only. */
function writeTokenFile(stateDir: string, record: DashboardTokenFile): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = dashboardTokenPath(stateDir);
  const temporary = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(record, null, 2), { mode: 0o600 });
  // Windows ignores POSIX modes. chmod repairs a temp file left by a crash.
  fs.chmodSync(temporary, 0o600);
  fs.renameSync(temporary, file);
}

export class DashboardServer {
  private readonly options: DashboardOptions;
  private server: http.Server | undefined;
  private boundPort = 0;
  private token = '';
  /** Session id to its expiry and its CSRF token (the terminal's POSTs need it). */
  private readonly sessions = new Map<string, { expiresAt: number; csrfToken: string }>();
  private readonly terminal: TerminalController | undefined;
  private failures: number[] = [];
  private lockedUntil = 0;

  constructor(options: DashboardOptions) {
    this.options = options;
    const commands = options.source.terminal;
    this.terminal =
      options.terminal !== false && commands !== undefined
        ? new TerminalController(commands, options.terminalOptions)
        : undefined;
  }

  get port(): number {
    return this.boundPort;
  }

  get address(): ReturnType<http.Server['address']> | undefined {
    return this.server?.address();
  }

  get tokenFile(): string {
    return dashboardTokenPath(this.options.stateDir);
  }

  async start(): Promise<number> {
    if (this.server !== undefined) return this.boundPort;
    const server = http.createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      server.once('error', onError);
      server.listen(this.options.port, DASHBOARD_HOST, () => {
        server.off('error', onError);
        resolve();
      });
    });
    server.on('error', (err) => logger.warn('Dashboard server error', { reason: err.message }));

    const address = server.address();
    this.boundPort = typeof address === 'object' && address !== null ? address.port : this.options.port;
    this.server = server;
    this.token = randomBytes(32).toString('base64url');

    try {
      writeTokenFile(this.options.stateDir, {
        port: this.boundPort,
        token: this.token,
        pid: process.pid,
        startedAt: Date.now(),
      });
    } catch (err) {
      await this.stop();
      throw err;
    }
    logger.info('Dashboard listening', { url: 'http://' + DASHBOARD_HOST + ':' + this.boundPort });
    return this.boundPort;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.sessions.clear();
    this.terminal?.close();
    // Remove the file only while it still holds our token: another daemon may
    // have written its own since.
    if (this.token !== '' && readDashboardToken(this.options.stateDir)?.token === this.token) {
      try {
        fs.rmSync(this.tokenFile, { force: true });
      } catch {
        // best effort
      }
    }
    this.token = '';
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private send(
    res: http.ServerResponse,
    status: number,
    body: string,
    extra: Record<string, string> = {},
  ): void {
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': body.startsWith('<!doctype') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
      ...extra,
    });
    res.end(body);
  }

  private hostAllowed(host: string | undefined): boolean {
    return host === DASHBOARD_HOST + ':' + this.boundPort || host === 'localhost:' + this.boundPort;
  }

  /** The exact Origin values a browser sends for this server's own pages. */
  private origins(): string[] {
    return ['http://' + DASHBOARD_HOST + ':' + this.boundPort, 'http://localhost:' + this.boundPort];
  }

  private session(req: http.IncomingMessage): { id: string; csrfToken: string } | undefined {
    const id = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    if (id === undefined) return undefined;
    const record = this.sessions.get(id);
    if (record === undefined) return undefined;
    if (record.expiresAt < Date.now()) {
      this.sessions.delete(id);
      return undefined;
    }
    return { id, csrfToken: record.csrfToken };
  }

  private validSession(req: http.IncomingMessage): boolean {
    return this.session(req) !== undefined;
  }

  private loginLocked(now: number): boolean {
    return now < this.lockedUntil;
  }

  private recordFailure(now: number): void {
    this.failures = this.failures.filter((at) => now - at < LOGIN_WINDOW_MS);
    this.failures.push(now);
    if (this.failures.length >= LOGIN_MAX_FAILURES) {
      this.lockedUntil = now + LOGIN_LOCKOUT_MS;
      this.failures = [];
      logger.warn('Dashboard login locked for a minute after repeated failures');
    }
  }

  private login(url: URL, res: http.ServerResponse): void {
    const now = Date.now();
    if (this.loginLocked(now)) {
      this.send(res, 429, 'Too many attempts.', {
        'Retry-After': String(Math.ceil((this.lockedUntil - now) / 1000)),
      });
      return;
    }
    const given = url.searchParams.get('token') ?? '';
    if (this.token === '' || !sameSecret(given, this.token)) {
      this.recordFailure(now);
      this.send(res, 401, 'Unauthorized.');
      return;
    }

    const session = randomBytes(32).toString('base64url');
    this.sessions.set(session, {
      expiresAt: now + SESSION_TTL_MS,
      csrfToken: randomBytes(32).toString('base64url'),
    });
    while (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    this.send(res, 303, 'See /', {
      Location: '/',
      'Set-Cookie':
        SESSION_COOKIE + '=' + session + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + SESSION_TTL_MS / 1000,
    });
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    try {
      if (!this.hostAllowed(req.headers.host)) {
        this.send(res, 403, 'Forbidden.');
        return;
      }

      const url = new URL(req.url ?? '/', 'http://' + DASHBOARD_HOST);
      if (this.terminal !== undefined && TerminalController.handles(url.pathname)) {
        const session = this.session(req);
        if (session === undefined) {
          req.resume();
          this.send(res, 401, 'Unauthorized. Run: vigyl dashboard');
          return;
        }
        this.terminal.handle(req, res, url, {
          sessionId: session.id,
          csrfToken: session.csrfToken,
          origins: this.origins(),
        });
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        this.send(res, 405, 'Method not allowed.', { Allow: 'GET, HEAD' });
        return;
      }

      if (url.pathname === '/login') {
        this.login(url, res);
        return;
      }
      if (!this.validSession(req)) {
        this.send(res, 401, 'Unauthorized. Run: vigyl dashboard');
        return;
      }

      if (url.pathname === '/') {
        this.send(res, 200, renderHistoryPage(this.options.source, this.terminal !== undefined));
        return;
      }
      const prefix = '/command/';
      if (url.pathname.startsWith(prefix)) {
        const id = url.pathname.slice(prefix.length);
        const html = isValidCommandId(id) ? renderCommandPage(this.options.source, id) : undefined;
        if (html === undefined) this.send(res, 404, 'No stored output for that command.');
        else this.send(res, 200, html);
        return;
      }
      this.send(res, 404, 'Not found.');
    } catch (err) {
      logger.warn('Dashboard request failed', { reason: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) this.send(res, 500, 'Internal error.');
      else res.end();
    }
  }
}

/**
 * Start the dashboard, or log why it could not and return undefined.
 *
 * Never throws: the dashboard is a convenience, and a port already in use must
 * not take down a daemon that is otherwise working.
 */
export async function startDashboard(options: DashboardOptions): Promise<DashboardServer | undefined> {
  const dashboard = new DashboardServer(options);
  try {
    await dashboard.start();
    return dashboard;
  } catch (err) {
    logger.warn('Dashboard did not start; the daemon keeps running without it', {
      port: options.port,
      reason: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}
