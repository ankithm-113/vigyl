/**
 * The Team usage page: who may see it (everyone else gets 404, as if it did
 * not exist), what it counts, and that no request text or output reaches it.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { DashboardServer, SECURITY_HEADERS, readDashboardToken, type DashboardSource } from './dashboard';
import { DASHBOARD_OWNER, SIGNED_IN_SECURITY_HEADERS } from './dashboard-shared';
import { HistoryStore } from './history';
import type { DashboardSaml, SamlService } from './saml';
import {
  TEAM_USAGE_WINDOW_MS,
  localTime,
  ownerLabel,
  summarizeUsage,
  teamUsageAllowed,
  type TeamUsageOptions,
} from './team-usage';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-24T12:00:00Z');
const PHONE = 'abcdef0123456789abcdef01';
const LAPTOP = '0123456789abcdef01234567';
const QUIET = 'fedcba9876543210fedcba98';
const MARKER = 'zq7-unique-marker-' + 'x9k2';

let dir: string;
let history: HistoryStore;
let server: DashboardServer | undefined;
let plan: string;

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(port: number, pathname: string, cookie?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: '127.0.0.1:' + port };
    if (cookie !== undefined) headers['Cookie'] = cookie;
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** A SAML service that signs in whatever email the test names: the real one is tested in saml.test.ts. */
function fakeSaml(): { saml: DashboardSaml; next: { email: string } } {
  const next = { email: 'alice@example.com' };
  const service = {
    complete: () => ({ ok: true as const, email: next.email }),
    startLogin: async () => ({ location: 'https://idp.test/sso', nonce: 'n' }),
    acceptResponse: async () => ({ ok: false as const, reason: 'not used' }),
    metadataXml: () => '<x/>',
  } as unknown as SamlService;
  return { saml: { service, plan: () => plan, required: false, sessionHours: 8 }, next };
}

function source(): DashboardSource {
  return {
    recentCommands: (limit) => history.recentAcrossChats(limit),
    readLog: () => undefined,
    devices: () => [{ deviceId: LAPTOP, label: 'build laptop' }],
  };
}

function usageOptions(extra: Partial<TeamUsageOptions> = {}): TeamUsageOptions {
  return {
    plan: () => plan,
    adminEmails: ['admin@example.com'],
    now: () => NOW,
    team: {
      members: () => [
        { deviceId: PHONE, name: 'Priya <b>phone</b>' },
        { deviceId: QUIET, name: 'Quiet tablet' },
      ],
      seatsUsed: () => 3,
      seatLimit: () => null,
    },
    onCall: { current: () => ({ deviceId: PHONE, end: '2026-12-25T09:00:00Z' }) },
    webhooks: () => [{ id: 'hookid1234567890abcdef', name: 'deploy-bot' }],
    approvals: () => ({ approvalsRequested: 4, approvalsGranted: 3, approvalsDenied: 1, uptimeMs: 5 * 3_600_000 }),
    ...extra,
  };
}

const fake = fakeSaml();

async function startServer(options: TeamUsageOptions | null = usageOptions()): Promise<DashboardServer> {
  server = new DashboardServer({
    port: 0,
    stateDir: path.join(dir, '.vigyl'),
    source: source(),
    saml: fake.saml,
    ...(options === null ? {} : { teamUsage: options }),
  });
  await server.start();
  return server;
}

async function tokenLogin(port: number): Promise<string> {
  const record = readDashboardToken(path.join(dir, '.vigyl'));
  assert.ok(record);
  const reply = await request(port, '/login?token=' + encodeURIComponent(record.token));
  assert.equal(reply.status, 303);
  return (reply.headers['set-cookie']?.[0] ?? '').split(';')[0] ?? '';
}

async function samlLogin(port: number, email: string): Promise<string> {
  fake.next.email = email;
  const reply = await request(port, '/saml/complete', 'vigyl_saml_pre=n');
  assert.equal(reply.status, 200);
  const cookie = (reply.headers['set-cookie'] ?? []).find((value) => value.startsWith('vigyl_dashboard='));
  assert.ok(cookie);
  return cookie.split(';')[0] ?? '';
}

function seed(): void {
  const old = NOW - TEAM_USAGE_WINDOW_MS - DAY;
  // Inside the window.
  history.record(PHONE, { at: NOW - 2 * DAY, userMessage: 'restart ' + MARKER, command: 'systemctl restart ' + MARKER, status: 'completed', exitCode: 0 });
  history.record(PHONE, { at: NOW - 1 * DAY, userMessage: 'deploy', command: 'npm run deploy', status: 'failed', exitCode: 1 });
  history.record(PHONE, { at: NOW - 3 * DAY, userMessage: 'rm -rf /', command: 'rm -rf /', status: 'rejected' });
  history.record(DASHBOARD_OWNER, { at: NOW - 5 * DAY, userMessage: 'ls', command: 'ls', status: 'completed', exitCode: 0 });
  history.record('saml:admin@example.com', { at: NOW - 6 * DAY, userMessage: 'df -h', command: 'df -h', status: 'completed', exitCode: 0 });
  history.record('12345', { at: NOW - 7 * DAY, userMessage: 'uptime', command: 'uptime', status: 'completed', exitCode: 0 });
  history.record('slack:T1:U42', { at: NOW - 8 * DAY, userMessage: 'what is the db', status: 'tool_result' });
  history.record('webhook:hookid1234567890abcdef', { at: NOW - 9 * DAY, userMessage: 'deploy', command: 'deploy.sh', status: 'completed', exitCode: 0 });
  history.record(LAPTOP, { at: NOW - 10 * DAY, userMessage: 'make', command: 'make', status: 'completed', exitCode: 0 });
  // Older than 30 days: never counted.
  history.record(PHONE, { at: old, userMessage: 'ancient', command: 'ancient', status: 'completed', exitCode: 0 });
  history.record('99999', { at: old, userMessage: 'ancient', command: 'ancient', status: 'completed', exitCode: 0 });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-team-usage-'));
  history = new HistoryStore(path.join(dir, 'history.json'));
  plan = 'enterprise';
});

afterEach(async () => {
  if (server) await server.stop();
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('team usage: who may see it', () => {
  it('404 without a session, and the same 404 as a page that does not exist', async () => {
    const s = await startServer();
    const missing = await request(s.port, '/no-such-page', await tokenLogin(s.port));
    const reply = await request(s.port, '/team');
    assert.equal(reply.status, 404);
    assert.equal(reply.body, missing.body);
  });

  it('200 for the token session (the machine owner), with the read-only headers', async () => {
    const s = await startServer();
    const reply = await request(s.port, '/team', await tokenLogin(s.port));
    assert.equal(reply.status, 200);
    assert.match(reply.body, /<h1>Team usage<[/]h1>/);
    assert.equal(reply.headers['content-security-policy'], SECURITY_HEADERS['Content-Security-Policy']);
    assert.doesNotMatch(reply.body, /<script/i);
  });

  it('404 on a plan that is not Enterprise, even for the machine owner, and again when it lapses', async () => {
    const s = await startServer();
    const cookie = await tokenLogin(s.port);
    for (const other of ['free', 'pro', 'team']) {
      plan = other;
      assert.equal((await request(s.port, '/team', cookie)).status, 404, other);
      assert.doesNotMatch((await request(s.port, '/', cookie)).body, /Team usage/, 'no link either');
    }
    plan = 'enterprise';
    assert.equal((await request(s.port, '/team', cookie)).status, 200);
    plan = 'team';
    assert.equal((await request(s.port, '/team', cookie)).status, 404);
  });

  it('404 when the page is not configured', async () => {
    const s = await startServer(null);
    assert.equal((await request(s.port, '/team', await tokenLogin(s.port))).status, 404);
  });

  it('404 for a SAML user not in admin_emails; 200 with the Sign out bar for a listed admin', async () => {
    const s = await startServer();
    const member = await samlLogin(s.port, 'bob@example.com');
    assert.equal((await request(s.port, '/team', member)).status, 404);
    assert.doesNotMatch((await request(s.port, '/', member)).body, /Team usage/);

    const admin = await samlLogin(s.port, 'admin@example.com');
    const reply = await request(s.port, '/team', admin);
    assert.equal(reply.status, 200);
    assert.match(reply.body, /Signed in as admin@example.com/);
    assert.equal(reply.headers['content-security-policy'], SIGNED_IN_SECURITY_HEADERS['Content-Security-Policy']);
    assert.match((await request(s.port, '/', admin)).body, /href="[/]team"/);
  });

  it('teamUsageAllowed: case-insensitive admin match, owner must match the email, a throwing plan is no', () => {
    const options = usageOptions({ adminEmails: ['Admin@Example.com'] });
    assert.equal(teamUsageAllowed(options, { owner: DASHBOARD_OWNER }), true);
    assert.equal(teamUsageAllowed(options, { owner: 'saml:admin@example.com', email: 'admin@example.com' }), true);
    assert.equal(teamUsageAllowed(options, { owner: 'saml:bob@example.com', email: 'admin@example.com' }), false);
    assert.equal(teamUsageAllowed(options, { owner: DASHBOARD_OWNER, email: 'bob@example.com' }), false);
    assert.equal(teamUsageAllowed(options, { owner: PHONE }), false);
    assert.equal(teamUsageAllowed(undefined, { owner: DASHBOARD_OWNER }), false);
    const broken = usageOptions({
      plan: () => {
        throw new Error('licence unreadable');
      },
    });
    assert.equal(teamUsageAllowed(broken, { owner: DASHBOARD_OWNER }), false);
  });
});

describe('team usage: what it shows', () => {
  it('counts per owner over the last 30 days; older rows are left out', () => {
    seed();
    const rows = summarizeUsage(history.recentAcrossChats(10_000), NOW, { devices: [], members: [], webhooks: [] });
    const byOwner = new Map(rows.map((row) => [row.owner, row]));
    assert.equal(byOwner.get(PHONE)?.requests, 3);
    assert.equal(byOwner.get(PHONE)?.commandsRun, 2, 'completed and failed ran; rejected did not');
    assert.equal(byOwner.get(PHONE)?.lastActive, NOW - DAY);
    assert.equal(byOwner.get('slack:T1:U42')?.commandsRun, 0);
    assert.equal(byOwner.has('99999'), false, 'only old rows: not listed');
    assert.equal(rows.reduce((sum, row) => sum + row.requests, 0), 9);
    assert.equal(rows[0]?.owner, PHONE, 'most recently active first');
    // A future row (clock skew, bad file) is not counted either.
    const future = summarizeUsage([{ owner: 'x', entry: { at: NOW + DAY, userMessage: 'm', status: 'completed' } }], NOW, {
      devices: [],
      members: [],
      webhooks: [],
    });
    assert.equal(future.length, 0);
  });

  it('labels each kind of sender', () => {
    const context = {
      devices: [{ deviceId: LAPTOP, label: 'build laptop' }],
      members: [{ deviceId: PHONE, name: 'Priya' }],
      webhooks: [{ id: 'hookid1234567890abcdef', name: 'deploy-bot' }],
    };
    assert.equal(ownerLabel(DASHBOARD_OWNER, context), 'This machine');
    assert.equal(ownerLabel('saml:admin@example.com', context), 'admin@example.com');
    assert.equal(ownerLabel('12345', context), 'Telegram chat 12345');
    assert.equal(ownerLabel('-100200', context), 'Telegram chat -100200');
    assert.equal(ownerLabel('slack:T1:U42', context), 'Slack user U42');
    assert.equal(ownerLabel('webhook:hookid1234567890abcdef', context), 'Webhook deploy-bot');
    assert.equal(ownerLabel('webhook:goneid1234567890', context), 'Webhook goneid (removed)');
    assert.equal(ownerLabel(PHONE, context), 'Priya');
    assert.equal(ownerLabel(LAPTOP, context), 'build laptop');
    assert.equal(ownerLabel(QUIET, context), 'Device fedcba98');
  });

  it('renders the table, totals, on-call and seats; never command text or output; escapes labels', async () => {
    seed();
    const s = await startServer();
    const reply = await request(s.port, '/team', await tokenLogin(s.port));
    assert.equal(reply.status, 200);
    const html = reply.body;

    assert.equal(html.includes(MARKER), false, 'no request text or command on this page');
    for (const text of ['systemctl', 'npm run deploy', 'rm -rf', 'df -h', 'uptime', 'ancient', 'what is the db']) {
      assert.equal(html.includes(text), false, text);
    }
    assert.equal(html.includes('<b>phone</b>'), false, 'markup in a member name is escaped');
    assert.match(html, /Priya &lt;b&gt;phone&lt;[/]b&gt;/);

    const row = (label: string): string => {
      const start = html.indexOf('<tr><td>' + label + '</td>');
      assert.notEqual(start, -1, label);
      return html.slice(start, html.indexOf('</tr>', start));
    };
    assert.match(row('Priya &lt;b&gt;phone&lt;/b&gt;'), /<td>3<[/]td><td>2<[/]td>/);
    assert.match(row('This machine'), /<td>1<[/]td><td>1<[/]td>/);
    assert.match(row('admin@example.com'), /<td>1<[/]td><td>1<[/]td>/);
    assert.match(row('Telegram chat 12345'), /<td>1<[/]td><td>1<[/]td>/);
    assert.match(row('Slack user U42'), /<td>1<[/]td><td>0<[/]td>/);
    assert.match(row('Webhook deploy-bot'), /<td>1<[/]td><td>1<[/]td>/);
    assert.match(row('build laptop'), /<td>1<[/]td><td>1<[/]td>/);
    assert.match(row('Quiet tablet'), /<td>0<[/]td><td>0<[/]td>.*<td>-<[/]td>$/, 'a quiet member is still listed');
    assert.equal(html.includes('Telegram chat 99999'), false, 'only rows older than 30 days');
    assert.match(row('This machine'), /not recorded/, 'approvals are not in the history: said so, not invented');

    assert.match(html, /<tfoot><tr><th>Total [(]8 senders[)]<[/]th><th>9<[/]th><th>7<[/]th>/);
    assert.ok(html.includes(localTime(NOW - DAY)), 'last active in local time');
    assert.match(html, /On call now: Priya &lt;b&gt;phone&lt;[/]b&gt; [(]until /);
    assert.match(html, /Seats: 3 used of unlimited/);
    assert.match(html, /4 approval requests, 3 approved, 1 denied/);
  });

  it('says so when nobody is on call, there is no schedule, or no team', async () => {
    const s = await startServer(usageOptions({ onCall: { current: () => undefined } }));
    assert.match((await request(s.port, '/team', await tokenLogin(s.port))).body, /On call now: nobody[.]/);
    await s.stop();
    const { onCall: _o, team: _t, ...bare } = usageOptions();
    const t = await startServer(bare);
    const html = (await request(t.port, '/team', await tokenLogin(t.port))).body;
    assert.match(html, /no on-call schedule on this server/);
    assert.match(html, /Seats: no team on this server/);
    assert.match(html, /No requests in the last 30 days/);
  });

  it('shows a numeric seat limit when there is one', async () => {
    const team = { members: () => [], seatsUsed: () => 2, seatLimit: () => 5 };
    const s = await startServer(usageOptions({ team }));
    assert.match((await request(s.port, '/team', await tokenLogin(s.port))).body, /Seats: 2 used of 5/);
  });
});
