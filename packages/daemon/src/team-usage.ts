/**
 * The dashboard's Team usage page (Month 8, Enterprise only): per sender, how
 * many requests and commands the last 30 days held, and who is on call.
 *
 * The guide asked for GET /api/enterprise/metrics on the billing server, with
 * the licence key sent in an x-license-key header (the licence-header design
 * already refused in Month 6). This is the opposite shape: a page on the
 * loopback dashboard, built from the daemon's own history, for the machine
 * owner's token session and for SAML users listed in saml.admin_emails only.
 * Anyone else gets the same 404 as a page that does not exist. No JSON API, no
 * licence key, no call to the billing server.
 *
 * Counts only. Nothing here reads a request's text, its shell command or its
 * output, so none of it can reach the page.
 */
import { renderAnalyticsSection, type TeamAnalytics } from './analytics';
import { DASHBOARD_OWNER, escapeHtml } from './dashboard-shared';
import type { HistoryEntry } from './history';
import { SAML_OWNER_PREFIX } from './saml';

export const TEAM_USAGE_PATH = '/team';
export const TEAM_USAGE_WINDOW_DAYS = 30;
export const TEAM_USAGE_WINDOW_MS = TEAM_USAGE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
/** More than history can hold (20 rows per sender, 100 senders), so nothing kept is missed. */
export const TEAM_USAGE_SCAN_LIMIT = 10_000;

const NL = String.fromCharCode(10);
const NOT_RECORDED = '<td class="na">not recorded</td>';

/** The team as this page reads it (TeamManager has all three). */
export interface TeamUsageTeam {
  members(): ReadonlyArray<{ deviceId: string; name: string }>;
  seatsUsed(): number;
  /** null: unlimited (Enterprise). */
  seatLimit(): number | null;
}

export interface TeamUsageOptions {
  /** The effective licence plan, read on every request: the page exists only on Enterprise. */
  plan: () => string;
  /** saml.admin_emails: the SAML users who may see the page. */
  adminEmails: readonly string[];
  team?: TeamUsageTeam;
  /** OnCallStore has it. */
  onCall?: { current(): { deviceId: string; end: string } | undefined };
  /** Webhook names, so a row reads "Webhook deploy-bot" (WebhookStore.list). */
  webhooks?: () => ReadonlyArray<{ id: string; name: string }>;
  /** The daemon's process-wide approval counters (VigylDaemon.stats). */
  approvals?: () => { approvalsRequested: number; approvalsGranted: number; approvalsDenied: number; uptimeMs: number };
  /**
   * Month 16: team analytics from the audit log and incidents (analytics.ts).
   * With it, the approval columns are filled per sender and an Analytics
   * section follows the table.
   */
  analytics?: () => TeamAnalytics | undefined;
  /** Clock (tests). */
  now?: () => number;
}

/** Who is asking: a dashboard session's owner, and its email when it is a SAML sign-in. */
export interface TeamUsageViewer {
  owner: string;
  email?: string;
}

/**
 * Whether this session may see the page: an Enterprise plan, and either the
 * token-file session (the machine owner) or a SAML user in admin_emails.
 */
export function teamUsageAllowed(options: TeamUsageOptions | undefined, viewer: TeamUsageViewer): boolean {
  if (options === undefined) return false;
  let plan: string;
  try {
    plan = options.plan();
  } catch {
    return false;
  }
  if (plan !== 'enterprise') return false;
  if (viewer.email === undefined) return viewer.owner === DASHBOARD_OWNER;
  const email = viewer.email.toLowerCase();
  if (viewer.owner !== SAML_OWNER_PREFIX + email) return false;
  return options.adminEmails.some((admin) => admin.toLowerCase() === email);
}

export interface LabelContext {
  devices: ReadonlyArray<{ deviceId: string; label?: string }>;
  members: ReadonlyArray<{ deviceId: string; name: string }>;
  webhooks: ReadonlyArray<{ id: string; name: string }>;
}

/** A sender as a person reads it. The owner key itself is never shown whole. */
export function ownerLabel(owner: string, context: LabelContext): string {
  if (owner === DASHBOARD_OWNER) return 'This machine';
  if (owner.startsWith(SAML_OWNER_PREFIX)) return owner.slice(SAML_OWNER_PREFIX.length);
  if (/^-?[0-9]+$/.test(owner)) return 'Telegram chat ' + owner;
  if (owner.startsWith('slack:')) return 'Slack user ' + (owner.split(':')[2] ?? '?');
  if (owner.startsWith('webhook:')) {
    const id = owner.slice('webhook:'.length);
    const hook = context.webhooks.find((candidate) => candidate.id === id);
    return 'Webhook ' + (hook !== undefined ? hook.name : id.slice(0, 6) + ' (removed)');
  }
  const member = context.members.find((candidate) => candidate.deviceId === owner);
  if (member !== undefined && member.name !== '') return member.name;
  const device = context.devices.find((candidate) => candidate.deviceId === owner);
  if (device?.label !== undefined && device.label !== '') return device.label;
  return 'Device ' + owner.slice(0, 8);
}

export interface OwnerUsage {
  owner: string;
  label: string;
  /** Every history row in the window: commands, refusals, tool answers, analyses. */
  requests: number;
  /** Rows where a shell command ran (completed or failed). */
  commandsRun: number;
  lastActive?: number;
}

function ran(entry: HistoryEntry): boolean {
  return entry.status === 'completed' || entry.status === 'failed';
}

/**
 * Per-owner counts over [now - 30 days, now]. `alsoList` adds owners with no
 * rows (team members who were quiet), so every seat shows up.
 */
export function summarizeUsage(
  rows: ReadonlyArray<{ owner: string; entry: HistoryEntry }>,
  now: number,
  context: LabelContext,
  alsoList: readonly string[] = [],
): OwnerUsage[] {
  const since = now - TEAM_USAGE_WINDOW_MS;
  const byOwner = new Map<string, OwnerUsage>();
  const slot = (owner: string): OwnerUsage => {
    let usage = byOwner.get(owner);
    if (usage === undefined) {
      usage = { owner, label: ownerLabel(owner, context), requests: 0, commandsRun: 0 };
      byOwner.set(owner, usage);
    }
    return usage;
  };
  for (const { owner, entry } of rows) {
    if (!Number.isFinite(entry.at) || entry.at < since || entry.at > now) continue;
    const usage = slot(owner);
    usage.requests += 1;
    if (ran(entry)) usage.commandsRun += 1;
    if (usage.lastActive === undefined || entry.at > usage.lastActive) usage.lastActive = entry.at;
  }
  for (const owner of alsoList) slot(owner);
  return [...byOwner.values()].sort(
    (a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0) || a.label.localeCompare(b.label),
  );
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** The server's local time with its UTC offset, e.g. 2026-12-24 09:30 (UTC+05:30). */
export function localTime(at: number): string {
  const d = new Date(at);
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return (
    d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes()) +
    ' (UTC' + sign + pad(Math.floor(abs / 60)) + ':' + pad(abs % 60) + ')'
  );
}

function quiet<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** The page body (the dashboard adds the shell, the styles and the Sign out bar). */
export function renderTeamUsageBody(
  rows: ReadonlyArray<{ owner: string; entry: HistoryEntry }>,
  devices: ReadonlyArray<{ deviceId: string; label?: string }>,
  options: TeamUsageOptions,
): string {
  const now = (options.now ?? Date.now)();
  const members = options.team === undefined ? [] : quiet(() => options.team!.members(), []);
  const webhooks = options.webhooks === undefined ? [] : quiet(options.webhooks, []);
  const context: LabelContext = { devices, members, webhooks };
  const usage = summarizeUsage(rows, now, context, members.map((member) => member.deviceId));

  let onCallLine: string;
  if (options.onCall === undefined) {
    onCallLine = 'On call now: no on-call schedule on this server.';
  } else {
    const shift = quiet(() => options.onCall!.current(), undefined);
    onCallLine =
      shift === undefined
        ? 'On call now: nobody.'
        : 'On call now: ' + escapeHtml(ownerLabel(shift.deviceId, context)) +
          ' (until ' + escapeHtml(localTime(Date.parse(shift.end))) + ').';
  }

  let seatsLine: string;
  if (options.team === undefined) {
    seatsLine = 'Seats: no team on this server.';
  } else {
    const used = quiet(() => options.team!.seatsUsed(), undefined);
    const limit = quiet(() => options.team!.seatLimit(), null);
    seatsLine =
      'Seats: ' + (used === undefined ? 'unknown' : escapeHtml(used)) + ' used of ' +
      (limit === null ? 'unlimited' : escapeHtml(limit)) + ' (members and pending invites).';
  }

  const analytics = options.analytics === undefined ? undefined : quiet(options.analytics, undefined);
  const approvalsOf = new Map((analytics?.perPerson ?? []).map((person) => [person.owner, person]));
  const approvalCells = (owner: string | undefined): string => {
    if (analytics === undefined) return NOT_RECORDED + NOT_RECORDED + NOT_RECORDED;
    const rows = owner === undefined ? [...approvalsOf.values()] : [approvalsOf.get(owner)].filter((row) => row !== undefined);
    const sum = (pick: (row: (typeof rows)[number]) => number): number => rows.reduce((total, row) => total + pick(row), 0);
    const tag = owner === undefined ? 'th' : 'td';
    return (
      '<' + tag + '>' + sum((row) => row.approvalsRequested) + '</' + tag + '>' +
      '<' + tag + '>' + sum((row) => row.approvalsGranted) + '</' + tag + '>' +
      '<' + tag + '>' + sum((row) => row.approvalsDenied) + '</' + tag + '>'
    );
  };

  const header =
    '<thead><tr><th>Sender</th><th>Requests</th><th>Commands run</th><th>Needed approval</th>' +
    '<th>Approved</th><th>Denied</th><th>Last active</th></tr></thead>';
  const body = usage.map(
    (row) =>
      '<tr><td>' + escapeHtml(row.label) + '</td><td>' + row.requests + '</td><td>' + row.commandsRun + '</td>' +
      approvalCells(row.owner) +
      '<td>' + (row.lastActive === undefined ? '-' : escapeHtml(localTime(row.lastActive))) + '</td></tr>',
  );
  const lastActive = usage.reduce<number | undefined>(
    (latest, row) => (row.lastActive !== undefined && (latest === undefined || row.lastActive > latest) ? row.lastActive : latest),
    undefined,
  );
  const totals =
    '<tfoot><tr><th>Total (' + usage.length + (usage.length === 1 ? ' sender' : ' senders') + ')</th>' +
    '<th>' + usage.reduce((sum, row) => sum + row.requests, 0) + '</th>' +
    '<th>' + usage.reduce((sum, row) => sum + row.commandsRun, 0) + '</th>' +
    approvalCells(undefined) +
    '<th>' + (lastActive === undefined ? '-' : escapeHtml(localTime(lastActive))) + '</th></tr></tfoot>';

  const approvals = options.approvals === undefined ? undefined : quiet(options.approvals, undefined);
  const approvalNote =
    approvals === undefined
      ? ''
      : '<p class="note">This daemon process, all senders together, since it started ' +
        escapeHtml(Math.floor(approvals.uptimeMs / 3_600_000)) + ' h ago: ' +
        escapeHtml(approvals.approvalsRequested) + ' approval requests, ' +
        escapeHtml(approvals.approvalsGranted) + ' approved, ' +
        escapeHtml(approvals.approvalsDenied) + ' denied (commands and tools; reset on restart).</p>';

  return [
    '<p><a href="/">&larr; history</a></p>',
    '<h1>Team usage</h1>',
    '<p class="note">The last ' + TEAM_USAGE_WINDOW_DAYS + ' days, counted from this server&#39;s own command history. ' +
      'Counts only: no request text, command or output is shown here.</p>',
    '<p>' + onCallLine + '</p>',
    '<p>' + seatsLine + '</p>',
    usage.length === 0
      ? '<p>No requests in the last ' + TEAM_USAGE_WINDOW_DAYS + ' days.</p>'
      : '<table>' + header + '<tbody>' + body.join('') + '</tbody>' + totals + '</table>',
    '<p class="note">Requests: every history row (commands, refusals, tool answers, analyses). ' +
      'Commands run: rows where a shell command ran, whether it succeeded or failed. ' +
      'History keeps the most recent requests per sender (20 by default), so a busy sender&#39;s count covers only what is kept.</p>',
    analytics === undefined
      ? '<p class="note">Approval requests, approvals and denials are not written to the history, ' +
        'so they are not recorded per sender.</p>'
      : '<p class="note">Needed approval, Approved and Denied: counted per sender from the audit log over the last ' +
        escapeHtml(analytics.days) + ' days (Denied includes approvals refused at approve time by a policy).</p>',
    approvalNote,
    analytics === undefined ? '' : renderAnalyticsSection(analytics),
  ].join(NL);
}
