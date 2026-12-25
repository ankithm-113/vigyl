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
 * SAML (Month 8, Enterprise only, saml.enabled): /saml/* signs a team member
 * in with the company IdP, and the session's owner becomes `saml:<email>`, so
 * their history, commands and approvals are their own. See saml.ts. The
 * token-file login keeps the owner `dashboard:local` and sees every owner's
 * history, as before.
 *
 * Team usage (Month 8, Enterprise only): /team shows per-sender counts from
 * the history, to the token-file session and to SAML users in
 * saml.admin_emails; everyone else gets 404. See team-usage.ts.
 *
 * It reads the history and output the daemon already keeps; it stores nothing
 * of its own beyond the token file.
 */
import { randomBytes, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { logger } from './logger';
import { audit } from './audit-log';
import { isValidCommandId } from './log-store';
import type { HistoryEntry } from './history';
import {
  DASHBOARD_OWNER,
  OUTPUT_TAIL_BYTES,
  SECURITY_HEADERS,
  SIGNED_IN_SECURITY_HEADERS,
  escapeHtml,
  renderableOutput,
  signedInBar,
  type SignedInViewer,
} from './dashboard-shared';
import { TerminalController, originAllowed, type TerminalCommands, type TerminalOptions } from './dashboard-terminal';
import { SAML_OWNER_PREFIX, type DashboardSaml } from './saml';
import { WorkflowEditorController, type WorkflowEditorSource } from './dashboard-workflows';
import { RecordingsController, type DashboardRecordingsSource } from './dashboard-recordings';
import { LLM_USAGE_PATH, TRAIL_PATH, WHY_PATH, renderLlmUsageBody, renderTrailBody, renderWhyBody, renderWhyList, type DashboardTrailSource, type DashboardWhySource } from './dashboard-why';
import { PURCHASES_PATH, USAGE_PATH, renderPurchasesBody, renderUsageBody } from './dashboard-economy';
import type { PurchasesFile } from './purchases';
import type { UsageMeterReport } from './usage-metering';
import type { UsageReport } from './llm-usage';
import { HEALTH_MAP_PATH, HEALTH_PATH, renderHealthBody, type DashboardHealthSource } from './dashboard-health';
import { INFRA_JSON_PATH, INFRA_PATH, MEMORY_PATH, infraJson, renderInfraBody, renderMemoryBody, type DashboardMemorySource } from './dashboard-memory';
import { WARROOM_PATH, renderWarRoomBody, warRoomRefreshHead, type WarRoomView } from './warroom';
import { MCP_APP_PATH, renderMcpAppBody, type McpAppPage } from './mcp-ui';
import { renderInboxBody, type InboxItem } from './inbox';
import { isPanelId, renderPanelListBody, renderPanelsBody, type PanelOutcome, type PanelSpec } from './panels';
import {
  TEAM_USAGE_PATH,
  TEAM_USAGE_SCAN_LIMIT,
  renderTeamUsageBody,
  teamUsageAllowed,
  type TeamUsageOptions,
} from './team-usage';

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
const LOGIN_COOKIE_SECONDS = 5 * 60;
const MAX_SESSIONS = 50;
const HISTORY_LIMIT = 100;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 10;
const LOGIN_LOCKOUT_MS = 60_000;
/** The pre-login cookie: holds the nonce that ties an IdP response to this browser. */
const SAML_PRE_COOKIE = 'vigyl_saml_pre';
/** A SAMLResponse is a few KB to tens of KB; anything near this is not one. */
export const MAX_ACS_BODY_BYTES = 256 * 1024;
const MAX_LOGOUT_BODY_BYTES = 4 * 1024;
const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded';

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
  /**
   * One owner's history, newest first (the daemon's commandHistory). A SAML
   * user sees only this; without it the recent list is filtered instead.
   */
  commandsFor?(owner: string, limit: number): readonly DashboardCommand[];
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
  /** SAML sign-in (saml.ts setupDashboardSaml). Without it /saml/* answers 404. */
  saml?: DashboardSaml;
  /** The Team usage page (team-usage.ts). Without it /team answers 404. */
  teamUsage?: TeamUsageOptions;
  /**
   * Month 16: the workflow editor (dashboard-workflows.ts). Without it
   * /workflows answers 404. Only the token-file session gets it.
   */
  workflows?: WorkflowEditorSource;
  /**
   * Month 16: session recordings (dashboard-recordings.ts). Without it
   * /recordings answers 404. A SAML sign-in sees only its own.
   */
  recordings?: DashboardRecordingsSource;
  /** Part 2: the /health page (snapshot, service map, uptime, forecasts). Without it /health answers 404. */
  health?: DashboardHealthSource;
  /** Part 2: the open war rooms, read on each request (warroom.ts). Without it /warroom answers 404. */
  warRooms?: { views(): WarRoomView[] };
  /**
   * Part 3 feature 123: a tool's MCP App page at /mcp-app?tool=<name>, inside
   * a sandbox="" iframe (mcp-ui.ts). Token-file session only. Without it 404.
   */
  mcpApps?: { page(tool: string): Promise<McpAppPage | undefined> };
  /** Part 3: trace records at /why and /why/<id>, for the token session only. Without it they answer 404. */
  why?: DashboardWhySource;
  /** Part 3 feature 191: reasoning trails at /trail/<ref>, for the token session only. Without it they answer 404. */
  trails?: DashboardTrailSource;
  /** Part 3: model cost and latency at /llm, for the token session only. Without it /llm answers 404. */
  llmUsage?: () => UsageReport;
  /** Part 3: /memory and /infra, for the token session only. Without it both answer 404. */
  knowledge?: DashboardMemorySource;
  /**
   * Part 3 feature 167: the agent inbox at /inbox, read-only. The token
   * session sees every item; a SAML user only their own. Without it 404.
   */
  inbox?: { items(viewer: string): InboxItem[] };
  /** Part 3 feature 165: saved panels at /panels and /panels/<id>, token session only. Without it 404. */
  panels?: { list(): PanelSpec[]; show(id: string): Promise<PanelOutcome> };
  /** Part 3 feature 179: budget, waiting purchases and receipts at /purchases (read-only). Token session only. */
  purchases?: () => { file?: PurchasesFile; error?: string };
  /** Part 3 feature 180: the metered usage report at /usage. Token session only. */
  usage?: () => UsageMeterReport;
}

/** A SAML user's view: only their own rows, and the Sign out bar. */
export interface DashboardScope {
  owner: string;
  viewer: SignedInViewer;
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
  if (owner.startsWith(SAML_OWNER_PREFIX)) return owner.slice(SAML_OWNER_PREFIX.length) + ' (SSO)';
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
  '.who{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 12px;color:#aaa}',
  'button{background:#fff;color:#000;border:1px solid #fff;padding:4px 10px;font:inherit;cursor:pointer}',
  'table{border-collapse:collapse;margin:0 0 16px;display:block;overflow-x:auto}',
  'th,td{border-top:1px solid #444;padding:6px 12px 6px 0;text-align:left;vertical-align:top;overflow-wrap:anywhere}',
  'tfoot th{border-top:2px solid #fff}',
  'td.na{color:#aaa}',
].join('');

function page(title: string, body: string, head = ''): string {
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    head,
    '<title>' + escapeHtml(title) + '</title>',
    '<style>' + STYLE + '</style>',
    '</head><body>',
    body,
    '</body></html>',
    '',
  ].join(NL);
}

/** The rows a page may show: everyone's for the token login, one owner's for a SAML user. */
function visibleCommands(source: DashboardSource, scope: DashboardScope | undefined): DashboardCommand[] {
  if (scope === undefined) return [...source.recentCommands(HISTORY_LIMIT)];
  const own =
    source.commandsFor !== undefined
      ? source.commandsFor(scope.owner, HISTORY_LIMIT)
      : source.recentCommands(HISTORY_LIMIT);
  // Filtered even when commandsFor answered: a row is shown only under its owner.
  return own.filter((row) => row.owner === scope.owner);
}

export function renderHistoryPage(
  source: DashboardSource,
  terminalLink = false,
  scope?: DashboardScope,
  teamLink = false,
  workflowsLink = false,
  recordingsLink = false,
  healthLink = false,
  warRoomsLink = false,
  /** Part 3: /inbox and /panels, when they are served to this session. */
  extraLinks: ReadonlyArray<{ href: string; label: string }> = [],
): string {
  const devices = source.devices?.() ?? [];
  const rows = visibleCommands(source, scope)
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
    scope === undefined ? '' : signedInBar(scope.viewer),
    '<h1>Vigyl command history</h1>',
    '<p class="note">Read-only. Newest first, up to ' + HISTORY_LIMIT + '.' +
      (scope === undefined ? '' : ' Only your own requests.') + '</p>',
    terminalLink ? '<p><a href="/terminal">Open the terminal &rarr;</a></p>' : '',
    teamLink ? '<p><a href="' + TEAM_USAGE_PATH + '">Team usage &rarr;</a></p>' : '',
    workflowsLink ? '<p><a href="/workflows">Workflows &rarr;</a></p>' : '',
    recordingsLink ? '<p><a href="/recordings">Recordings &rarr;</a></p>' : '',
    healthLink ? '<p><a href="' + HEALTH_PATH + '">Server health &rarr;</a></p>' : '',
    warRoomsLink ? '<p><a href="' + WARROOM_PATH + '">War rooms &rarr;</a></p>' : '',
    ...extraLinks.map((link) => '<p><a href="' + escapeHtml(link.href) + '">' + escapeHtml(link.label) + ' &rarr;</a></p>'),
    items.length === 0 ? '<p>No commands yet.</p>' : items.join(NL),
  ].join(NL);
  return page('Vigyl history', body);
}

export function renderCommandPage(source: DashboardSource, commandId: string, scope?: DashboardScope): string | undefined {
  // A SAML user may open only output their own request produced; another
  // owner's id is answered exactly like a missing one.
  if (scope !== undefined && !visibleCommands(source, scope).some((row) => row.entry.commandId === commandId)) {
    return undefined;
  }
  const log = source.readLog(commandId);
  if (log === undefined) return undefined;
  const output = renderableOutput(log.text);
  const body = [
    scope === undefined ? '' : signedInBar(scope.viewer),
    '<p><a href="/">&larr; history</a></p>',
    '<h1>Output ' + escapeHtml(commandId) + '</h1>',
    output.truncated ? '<p class="note">Showing the last ' + OUTPUT_TAIL_BYTES / 1024 + ' KB.</p>' : '',
    '<pre>' + escapeHtml(output.text) + '</pre>',
  ].join(NL);
  return page('Vigyl output ' + commandId, body);
}

/** The Team usage page. Only for a session teamUsageAllowed() accepts; the server checks that first. */
export function renderTeamUsagePage(source: DashboardSource, options: TeamUsageOptions, scope?: DashboardScope): string {
  const rows = source.recentCommands(TEAM_USAGE_SCAN_LIMIT);
  const devices = source.devices?.() ?? [];
  const body = [scope === undefined ? '' : signedInBar(scope.viewer), renderTeamUsageBody(rows, devices, options)].join(NL);
  return page('Vigyl team usage', body);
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

type BodyResult = { ok: true; body: string } | { ok: false; status: number };

/** Read a request body, refusing it (413) past maxBytes before it is all in memory. */
function readLimitedBody(req: http.IncomingMessage, maxBytes: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length'] ?? '0');
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      resolve({ ok: false, status: 413 });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        resolve({ ok: false, status: 413 });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, body: Buffer.concat(chunks).toString('utf-8') });
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 400 });
    });
  });
}

function isFormContentType(header: string | undefined): boolean {
  if (header === undefined) return false;
  return (header.split(';')[0] ?? '').trim().toLowerCase() === FORM_CONTENT_TYPE;
}

/** The one value of a form field, or undefined when it is missing or given twice. */
function singleField(form: URLSearchParams, name: string): string | undefined {
  const values = form.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

interface SessionRecord {
  expiresAt: number;
  csrfToken: string;
  owner: string;
  /** Set for a SAML sign-in. */
  email?: string;
}

export class DashboardServer {
  private readonly options: DashboardOptions;
  private server: http.Server | undefined;
  private boundPort = 0;
  private token = '';
  /** Session id to its expiry, CSRF token (the terminal's POSTs need it) and owner. */
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly terminal: TerminalController | undefined;
  private readonly workflowEditor: WorkflowEditorController | undefined;
  private readonly recordings: RecordingsController | undefined;
  private failures: number[] = [];
  private lockedUntil = 0;

  constructor(options: DashboardOptions) {
    this.options = options;
    const commands = options.source.terminal;
    this.terminal =
      options.terminal !== false && commands !== undefined
        ? new TerminalController(commands, options.terminalOptions)
        : undefined;
    this.workflowEditor = options.workflows === undefined ? undefined : new WorkflowEditorController(options.workflows);
    this.recordings = options.recordings === undefined ? undefined : new RecordingsController(options.recordings);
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
    extra: Record<string, string | string[]> = {},
    headers: Readonly<Record<string, string>> = SECURITY_HEADERS,
  ): void {
    res.writeHead(status, {
      ...headers,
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

  /**
   * SAML is on only while it is configured AND the licence is Enterprise,
   * checked on every request: a licence that lapses turns it off at once.
   */
  private samlActive(): boolean {
    const saml = this.options.saml;
    if (saml === undefined) return false;
    try {
      return saml.plan() === 'enterprise';
    } catch {
      return false;
    }
  }

  private session(req: http.IncomingMessage): ({ id: string } & SessionRecord) | undefined {
    const id = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    if (id === undefined) return undefined;
    const record = this.sessions.get(id);
    if (record === undefined) return undefined;
    // A SAML session ends with SAML: when the licence lapses it is gone too.
    if (record.expiresAt < Date.now() || (record.email !== undefined && !this.samlActive())) {
      this.sessions.delete(id);
      return undefined;
    }
    return { id, ...record };
  }

  /** A SAML user's page scope; undefined for the token-file session (everyone's history). */
  private scopeOf(session: SessionRecord): DashboardScope | undefined {
    if (session.email === undefined) return undefined;
    return { owner: session.owner, viewer: { email: session.email, csrfToken: session.csrfToken } };
  }

  /** The same session both logins create; only the owner, email and lifetime differ. */
  private createSession(owner: string, ttlMs: number, email?: string): string {
    const session = randomBytes(32).toString('base64url');
    this.sessions.set(session, {
      expiresAt: Date.now() + ttlMs,
      csrfToken: randomBytes(32).toString('base64url'),
      owner,
      ...(email === undefined ? {} : { email }),
    });
    while (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    return SESSION_COOKIE + '=' + session + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + Math.floor(ttlMs / 1000);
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

    this.send(res, 303, 'See /', {
      Location: '/',
      'Set-Cookie': this.createSession(DASHBOARD_OWNER, SESSION_TTL_MS),
    });
  }

  /** The 401 a visit without a session gets. With SAML on it offers the SSO sign-in. */
  private unauthorized(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    if (!this.samlActive()) {
      this.send(res, 401, 'Unauthorized. Run: vigyl dashboard');
      return;
    }
    if (this.options.saml?.required === true && (req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/') {
      this.send(res, 303, 'See /saml/login', { Location: '/saml/login' });
      return;
    }
    const body = [
      '<h1>Vigyl dashboard</h1>',
      '<p><a href="/saml/login">Sign in with your company account (SSO) &rarr;</a></p>',
      '<p class="note">On this computer you can also run: vigyl dashboard</p>',
    ].join(NL);
    this.send(res, 401, page('Vigyl sign in', body));
  }

  /** The one page every refused SAML sign-in gets. The reason goes to the log only. */
  private signInFailed(res: http.ServerResponse, reason: string): void {
    logger.warn('SAML sign-in refused', { reason });
    audit(this.options.stateDir, { type: 'saml_sign_in_failed', actor: 'system', target: 'saml', outcome: 'denied', detail: { reason } });
    const body = [
      '<h1>Sign-in failed</h1>',
      '<p>Vigyl could not sign you in. Ask the person who runs this server to check the Vigyl log.</p>',
      '<p><a href="/saml/login">Try again</a></p>',
    ].join(NL);
    this.send(res, 403, page('Sign-in failed', body), {
      'Set-Cookie': SAML_PRE_COOKIE + '=; HttpOnly; SameSite=Lax; Path=/saml; Max-Age=0',
    });
  }

  private async handleSaml(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const saml = this.options.saml;
    if (saml === undefined || !this.samlActive()) {
      req.resume();
      this.send(res, 404, 'Not found.');
      return;
    }
    const method = req.method ?? 'GET';
    const isGet = method === 'GET' || method === 'HEAD';

    if (url.pathname === '/saml/metadata' && isGet) {
      this.send(res, 200, saml.service.metadataXml(this.boundPort), {
        'Content-Type': 'application/samlmetadata+xml; charset=utf-8',
      });
      return;
    }

    if (url.pathname === '/saml/login' && isGet) {
      // The ACS URL and the pre-login cookie are on 127.0.0.1; a cookie set
      // under localhost would not be there when the IdP posts back.
      if (req.headers.host !== DASHBOARD_HOST + ':' + this.boundPort) {
        this.send(res, 303, 'See /saml/login', {
          Location: 'http://' + DASHBOARD_HOST + ':' + this.boundPort + '/saml/login',
        });
        return;
      }
      const { location, nonce } = await saml.service.startLogin(this.boundPort);
      // SameSite=Lax: the IdP's cross-site POST to /saml/acs does not carry
      // it (nothing there needs it), and the top-level GET to /saml/complete
      // after it does. Not Secure: this origin is plain http on loopback.
      this.send(res, 302, 'Redirecting to your identity provider.', {
        Location: location,
        'Set-Cookie': SAML_PRE_COOKIE + '=' + nonce + '; HttpOnly; SameSite=Lax; Path=/saml; Max-Age=' + LOGIN_COOKIE_SECONDS,
      });
      return;
    }

    if (url.pathname === '/saml/acs') {
      if (method !== 'POST') {
        req.resume();
        this.send(res, 405, 'Method not allowed.', { Allow: 'POST' });
        return;
      }
      if (!isFormContentType(req.headers['content-type'])) {
        req.resume();
        this.signInFailed(res, 'the ACS POST was not ' + FORM_CONTENT_TYPE);
        return;
      }
      const body = await readLimitedBody(req, MAX_ACS_BODY_BYTES);
      if (!body.ok) {
        if (body.status === 413) res.setHeader('Connection', 'close');
        this.signInFailed(res, body.status === 413 ? 'the ACS POST was larger than 256 KB' : 'the ACS POST could not be read');
        return;
      }
      const form = new URLSearchParams(body.body);
      const samlResponse = singleField(form, 'SAMLResponse');
      const relayState = singleField(form, 'RelayState');
      if (samlResponse === undefined || samlResponse === '') {
        this.signInFailed(res, 'no single SAMLResponse field in the POST');
        return;
      }
      if (relayState === undefined || relayState === '') {
        this.signInFailed(res, 'no RelayState: IdP-initiated sign-in is not accepted; start from /saml/login');
        return;
      }
      const outcome = await saml.service.acceptResponse(this.boundPort, samlResponse, relayState);
      if (!outcome.ok) {
        this.signInFailed(res, outcome.reason);
        return;
      }
      logger.info('SAML response accepted; waiting for the browser to complete', { domain: outcome.email.slice(outcome.email.indexOf('@') + 1) });
      this.send(res, 303, 'See /saml/complete', { Location: '/saml/complete' });
      return;
    }

    if (url.pathname === '/saml/complete' && isGet) {
      const nonce = parseCookies(req.headers.cookie).get(SAML_PRE_COOKIE) ?? '';
      const outcome = saml.service.complete(nonce);
      if (!outcome.ok) {
        this.signInFailed(res, outcome.reason);
        return;
      }
      const owner = SAML_OWNER_PREFIX + outcome.email;
      const cookie = this.createSession(owner, saml.sessionHours * 60 * 60 * 1000, outcome.email);
      logger.info('Dashboard SAML sign-in', { owner });
      audit(this.options.stateDir, { type: 'saml_sign_in', actor: outcome.email, target: 'dashboard', outcome: 'success' });
      // A 200 page, not a redirect: this request still belongs to the chain
      // the IdP's cross-site POST started, and a browser does not send the
      // SameSite=Strict session cookie on a redirect in that chain. The
      // refresh is a fresh, same-origin navigation, which does.
      const body = [
        '<h1>Signed in</h1>',
        '<p>Signed in as ' + escapeHtml(outcome.email) + '.</p>',
        '<p><a href="/">Continue to the dashboard &rarr;</a></p>',
      ].join(NL);
      this.send(res, 200, page('Vigyl signed in', body, '<meta http-equiv="refresh" content="0;url=/">'), {
        'Set-Cookie': [cookie, SAML_PRE_COOKIE + '=; HttpOnly; SameSite=Lax; Path=/saml; Max-Age=0'],
      });
      return;
    }

    req.resume();
    this.send(res, isGet || method === 'POST' ? 404 : 405, isGet || method === 'POST' ? 'Not found.' : 'Method not allowed.');
  }

  /** POST /logout: the session's CSRF token in a form field, from this origin only. */
  private async handleLogout(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      req.resume();
      this.send(res, 405, 'Method not allowed.', { Allow: 'POST' });
      return;
    }
    const session = this.session(req);
    if (session === undefined) {
      req.resume();
      this.send(res, 401, 'Unauthorized.');
      return;
    }
    if (!originAllowed(req.headers.origin, this.origins())) {
      req.resume();
      this.send(res, 403, 'Refused: the request did not come from this dashboard.');
      return;
    }
    if (!isFormContentType(req.headers['content-type'])) {
      req.resume();
      this.send(res, 415, 'Send ' + FORM_CONTENT_TYPE + '.');
      return;
    }
    const body = await readLimitedBody(req, MAX_LOGOUT_BODY_BYTES);
    if (!body.ok) {
      this.send(res, body.status, 'Refused.', { Connection: 'close' });
      return;
    }
    const csrf = singleField(new URLSearchParams(body.body), 'csrf') ?? '';
    if (!sameSecret(csrf, session.csrfToken)) {
      this.send(res, 403, 'Refused: missing or wrong CSRF token. Reload the page.');
      return;
    }
    this.sessions.delete(session.id);
    this.send(res, 303, 'Signed out.', {
      Location: '/',
      'Set-Cookie': SESSION_COOKIE + '=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
    });
  }

  private runAsync(work: Promise<void>, res: http.ServerResponse): void {
    work.catch((err: unknown) => {
      logger.warn('Dashboard request failed', { reason: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) this.send(res, 500, 'Internal error.');
      else res.end();
    });
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    try {
      if (!this.hostAllowed(req.headers.host)) {
        this.send(res, 403, 'Forbidden.');
        return;
      }

      const url = new URL(req.url ?? '/', 'http://' + DASHBOARD_HOST);
      if (url.pathname.startsWith('/saml/')) {
        this.runAsync(this.handleSaml(req, res, url), res);
        return;
      }
      if (url.pathname === '/logout') {
        this.runAsync(this.handleLogout(req, res), res);
        return;
      }
      if (this.terminal !== undefined && TerminalController.handles(url.pathname)) {
        const session = this.session(req);
        if (session === undefined) {
          req.resume();
          this.send(res, 401, 'Unauthorized. Run: vigyl dashboard');
          return;
        }
        const scope = this.scopeOf(session);
        this.terminal.handle(req, res, url, {
          sessionId: session.id,
          csrfToken: session.csrfToken,
          origins: this.origins(),
          owner: session.owner,
          ...(scope === undefined ? {} : { viewer: scope.viewer }),
        });
        return;
      }

      if (this.workflowEditor !== undefined && WorkflowEditorController.handles(url.pathname)) {
        const session = this.session(req);
        if (session === undefined) {
          req.resume();
          this.send(res, 401, 'Unauthorized. Run: vigyl dashboard');
          return;
        }
        // A saved workflow runs on this machine: the operator's session only, never a SAML sign-in.
        if (session.email !== undefined) {
          req.resume();
          this.send(res, 404, 'Not found.');
          return;
        }
        this.workflowEditor.handle(req, res, url, { csrfToken: session.csrfToken, origins: this.origins() });
        return;
      }

      if (this.recordings !== undefined && RecordingsController.handles(url.pathname)) {
        const session = this.session(req);
        if (session === undefined) {
          req.resume();
          this.send(res, 401, 'Unauthorized. Run: vigyl dashboard');
          return;
        }
        const scope = this.scopeOf(session);
        this.recordings.handle(req, res, url, {
          csrfToken: session.csrfToken,
          owner: session.owner,
          ...(scope === undefined ? {} : { viewer: scope.viewer }),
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
      const session = this.session(req);
      const teamVisible = session !== undefined && teamUsageAllowed(this.options.teamUsage, session);
      if (url.pathname === TEAM_USAGE_PATH && !teamVisible) {
        // No session, not Enterprise, or not an admin: the same 404 as a page
        // that does not exist, so the page's existence is not revealed.
        this.send(res, 404, 'Not found.');
        return;
      }
      if (session === undefined) {
        this.unauthorized(req, res, url);
        return;
      }
      const scope = this.scopeOf(session);
      const pageHeaders = scope === undefined ? SECURITY_HEADERS : SIGNED_IN_SECURITY_HEADERS;

      if (url.pathname === '/') {
        this.send(
          res,
          200,
          renderHistoryPage(this.options.source, this.terminal !== undefined, scope, teamVisible, this.workflowEditor !== undefined && scope === undefined, this.recordings !== undefined, this.options.health !== undefined && session.email === undefined, this.options.warRooms !== undefined, [
            ...(this.options.inbox !== undefined ? [{ href: '/inbox', label: 'Agent inbox' }] : []),
            ...(this.options.panels !== undefined && session.email === undefined ? [{ href: '/panels', label: 'Saved panels' }] : []),
          ]),
          {},
          pageHeaders,
        );
        return;
      }
      // Part 2: the server's health, for the operator's token session only (not a SAML sign-in).
      if ((url.pathname === HEALTH_PATH || url.pathname === HEALTH_MAP_PATH) && this.options.health !== undefined && session.email === undefined) {
        const health = this.options.health;
        this.runAsync(
          (async () => {
            if (url.pathname === HEALTH_MAP_PATH) {
              this.send(res, 200, JSON.stringify(await health.serviceGraph()), { 'Content-Type': 'application/json; charset=utf-8' }, pageHeaders);
              return;
            }
            const [snapshot, graph, uptime] = await Promise.all([health.snapshot(), health.serviceGraph(), health.uptimeText()]);
            this.send(res, 200, page('Vigyl health', renderHealthBody(snapshot, graph, uptime, health.forecastText())), {}, pageHeaders);
          })(),
          res,
        );
        return;
      }
      // Part 3 (features 149, 153): memory and the infrastructure graph, for the operator's token session only.
      const knowledge = this.options.knowledge;
      if ((url.pathname === MEMORY_PATH || url.pathname === INFRA_PATH || url.pathname === INFRA_JSON_PATH) && knowledge !== undefined && session.email === undefined) {
        if (url.pathname === MEMORY_PATH) {
          this.send(res, 200, page('Vigyl memory', renderMemoryBody(knowledge.memory())), {}, pageHeaders);
          return;
        }
        this.runAsync(
          (async () => {
            const graph = await knowledge.infraGraph();
            if (url.pathname === INFRA_JSON_PATH) this.send(res, 200, infraJson(graph), { 'Content-Type': 'application/json; charset=utf-8' }, pageHeaders);
            else this.send(res, 200, page('Vigyl infrastructure', renderInfraBody(graph)), {}, pageHeaders);
          })(),
          res,
        );
        return;
      }
      if (url.pathname === WARROOM_PATH && this.options.warRooms !== undefined) {
        const body = (scope === undefined ? '' : signedInBar(scope.viewer)) + renderWarRoomBody(this.options.warRooms.views());
        this.send(res, 200, page('Vigyl war rooms', body, warRoomRefreshHead()), {}, pageHeaders);
        return;
      }
      if (url.pathname === MCP_APP_PATH && this.options.mcpApps !== undefined && session.email === undefined) {
        const apps = this.options.mcpApps;
        const tool = url.searchParams.get('tool') ?? '';
        this.runAsync(
          (async () => {
            const found = /^[A-Za-z0-9_.-]{1,128}$/.test(tool) ? await apps.page(tool) : undefined;
            if (found === undefined) {
              this.send(res, 404, 'That tool has no MCP App page.');
              return;
            }
            this.send(res, 200, page('Vigyl: ' + found.server + ' app', renderMcpAppBody(found)), {}, pageHeaders);
          })(),
          res,
        );
        return;
      }
      // Part 3: trace records and model usage show every owner's requests, so only the operator's token session sees them.
      if ((url.pathname === WHY_PATH || url.pathname.startsWith(WHY_PATH + '/')) && this.options.why !== undefined && session.email === undefined) {
        if (url.pathname === WHY_PATH) {
          this.send(res, 200, page('Vigyl traces', renderWhyList(this.options.why)), {}, pageHeaders);
          return;
        }
        const record = this.options.why.load(url.pathname.slice(WHY_PATH.length + 1));
        if (record === undefined) this.send(res, 404, 'No trace record with that id.');
        else this.send(res, 200, page('Vigyl trace', renderWhyBody(record)), {}, pageHeaders);
        return;
      }
      if (url.pathname.startsWith(TRAIL_PATH + '/') && this.options.trails !== undefined && session.email === undefined) {
        const trail = this.options.trails.load(url.pathname.slice(TRAIL_PATH.length + 1));
        if (trail === undefined) this.send(res, 404, 'No reasoning trail with that ref.');
        else this.send(res, 200, page('Vigyl reasoning trail', renderTrailBody(trail)), {}, pageHeaders);
        return;
      }
      if (url.pathname === LLM_USAGE_PATH && this.options.llmUsage !== undefined && session.email === undefined) {
        this.send(res, 200, page('Vigyl model usage', renderLlmUsageBody(this.options.llmUsage())), {}, pageHeaders);
        return;
      }
      // Part 3 (167): read-only. A SAML user sees only what is theirs.
      if (url.pathname === '/inbox' && this.options.inbox !== undefined) {
        const items = this.options.inbox.items(scope === undefined ? DASHBOARD_OWNER : scope.owner);
        const body = (scope === undefined ? '' : signedInBar(scope.viewer)) + renderInboxBody(items);
        this.send(res, 200, page('Vigyl inbox', body), {}, pageHeaders);
        return;
      }
      // Part 3 (165): saved panels, for the operator's token session only.
      if ((url.pathname === '/panels' || url.pathname.startsWith('/panels/')) && this.options.panels !== undefined && session.email === undefined) {
        const panels = this.options.panels;
        if (url.pathname === '/panels') {
          this.send(res, 200, page('Vigyl panels', renderPanelListBody(panels.list())), {}, pageHeaders);
          return;
        }
        const id = url.pathname.slice('/panels/'.length);
        this.runAsync(
          (async () => {
            const outcome = isPanelId(id) ? await panels.show(id) : undefined;
            if (outcome === undefined || outcome.status !== 'panel') {
              this.send(res, 404, 'No saved panel with that id.');
              return;
            }
            this.send(res, 200, page('Vigyl: ' + outcome.spec.title, renderPanelsBody(outcome.spec, outcome.resolved)), {}, pageHeaders);
          })(),
          res,
        );
        return;
      }
      if (url.pathname === PURCHASES_PATH && this.options.purchases !== undefined && session.email === undefined) {
        this.send(res, 200, page('Vigyl purchases', renderPurchasesBody(this.options.purchases())), {}, pageHeaders);
        return;
      }
      if (url.pathname === USAGE_PATH && this.options.usage !== undefined && session.email === undefined) {
        this.send(res, 200, page('Vigyl usage', renderUsageBody(this.options.usage())), {}, pageHeaders);
        return;
      }
      if (url.pathname === TEAM_USAGE_PATH && this.options.teamUsage !== undefined) {
        this.send(res, 200, renderTeamUsagePage(this.options.source, this.options.teamUsage, scope), {}, pageHeaders);
        return;
      }
      const prefix = '/command/';
      if (url.pathname.startsWith(prefix)) {
        const id = url.pathname.slice(prefix.length);
        const html = isValidCommandId(id) ? renderCommandPage(this.options.source, id, scope) : undefined;
        if (html === undefined) this.send(res, 404, 'No stored output for that command.');
        else this.send(res, 200, html, {}, pageHeaders);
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
