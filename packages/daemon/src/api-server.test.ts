import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { IDLE_AGENT_STATE } from './agent-state';
import { API_KEY_PREFIX, ApiKeyStore, type ApiScope } from './api-keys';
import {
  ApiServer,
  apiBindingWarning,
  apiOwner,
  bearerToken,
  type ApiCommands,
  type ApiServerOptions,
  type ApprovalOutcome,
} from './api-server';
import type { VigylConfig } from './config';
import { VigylDaemon, type ApprovalRequiredResult, type CommandResult } from './daemon';
import { ApprovalStore, type ApprovalDelegate } from './hitl';
import type { MetricsOutcome } from './metrics';
import type { ParsedCommand, Supervisor } from './supervisor';

let workspace: string;
let server: ApiServer | undefined;
let base: string;

/** Built at run time: a real-looking OpenAI key that must never come back out. */
const LEAKED = 'sk-' + 'proj-' + 'R'.repeat(40);

function completed(output = 'ok'): CommandResult {
  return { status: 'completed', command: 'echo ok', description: 'Say ok.', attempts: 1, exitCode: 0, output, patches: [] };
}

function approvalResult(id = 'appr-1', expiresAt = Date.now() + 60_000): ApprovalRequiredResult {
  return {
    status: 'approval_required',
    approvalId: id,
    command: 'rm -r build',
    description: 'Delete the build folder.',
    isDestructive: true,
    expiresAt,
    reasons: ['the action is destructive'],
  };
}

interface Call {
  text: string;
  owner: string;
  delegates: readonly ApprovalDelegate[];
}

class FakeDaemon implements ApiCommands {
  public readonly calls: Call[] = [];
  constructor(public answer: (text: string) => Promise<CommandResult> | CommandResult = () => completed()) {}
  async handleCommand(
    text: string,
    _progress: unknown,
    options: { owner: string; delegates?: readonly ApprovalDelegate[] },
  ): Promise<CommandResult> {
    this.calls.push({ text, owner: options.owner, delegates: options.delegates ?? [] });
    return this.answer(text);
  }
}

const METRICS: MetricsOutcome = {
  status: 'metrics',
  snapshot: { status: 'metrics', source: 'datadog', fetchedAt: '2026-12-24T00:00:00.000Z', windowMinutes: 15, cached: false, metrics: [{ name: 'CPU', value: 12, unit: '%', status: 'ok' }] },
};

async function startServer(overrides: Partial<ApiServerOptions> = {}): Promise<ApiServer> {
  const created = new ApiServer({
    daemon: new FakeDaemon(),
    workspaceRoot: workspace,
    status: () => ({ version: '9.9.9', startedAt: Date.now() - 5_000, busy: false, pendingApprovals: 0, plan: 'pro', agents: IDLE_AGENT_STATE }),
    metrics: async () => METRICS,
    approvers: () => [{ owner: 42 }],
    port: 0,
    ...overrides,
  });
  const port = await created.start();
  server = created;
  base = 'http://127.0.0.1:' + port;
  return created;
}

function newKey(scopes: ApiScope[], name = 'ci'): { key: string; id: string } {
  const { key, record } = new ApiKeyStore(workspace).create({ name, scopes });
  return { key, id: record.id };
}

function auth(key: string): Record<string, string> {
  return { Authorization: 'Bearer ' + key };
}

async function post(key: string | undefined, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(base + '/v1/commands', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key === undefined ? {} : auth(key)), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function get(pathname: string, key?: string): Promise<Response> {
  return fetch(base + pathname, { headers: key === undefined ? {} : auth(key) });
}

function assertSafeHeaders(res: Response): void {
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-type') ?? '', /^application[/]json/);
  for (const name of res.headers.keys()) assert.equal(name.startsWith('access-control-'), false, name);
}

async function waitFor(check: () => Promise<boolean>, ms = 2_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting');
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-api-server-')));
});
afterEach(async () => {
  await server?.stop();
  server = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('bearerToken', () => {
  it('reads only Authorization: Bearer', () => {
    const key = API_KEY_PREFIX + 'a'.repeat(43);
    assert.equal(bearerToken('Bearer ' + key), key);
    assert.equal(bearerToken('bearer ' + key), key);
    assert.equal(bearerToken('Basic ' + key), undefined);
    assert.equal(bearerToken(key), undefined);
    assert.equal(bearerToken('Bearer '), undefined);
    assert.equal(bearerToken(undefined), undefined);
    assert.equal(bearerToken([key]), undefined);
  });
});

describe('apiBindingWarning', () => {
  it('warns for anything but loopback', () => {
    assert.equal(apiBindingWarning('127.0.0.1'), null);
    assert.match(apiBindingWarning('0.0.0.0') ?? '', /every network interface.*TLS/);
  });
});

describe('API authentication', () => {
  it('gives one generic 401 for a missing, malformed, unknown, expired or revoked key', async () => {
    await startServer();
    const { key, id } = newKey(['status:read']);
    const past = new Date(Date.now() - 3 * 86_400_000);
    const expired = new ApiKeyStore(workspace, { now: () => past }).create({ name: 'old', scopes: ['status:read'], expiresInDays: 1 }).key;
    const revoked = newKey(['status:read'], 'gone');
    new ApiKeyStore(workspace).revoke(revoked.id);

    const attempts: Array<Record<string, string>> = [
      {},
      { Authorization: 'Basic ' + key },
      { Authorization: key },
      { Authorization: 'Bearer nope' },
      { Authorization: 'Bearer ' + API_KEY_PREFIX + 'Q'.repeat(43) },
      auth(expired),
      auth(revoked.key),
    ];
    const bodies = new Set<string>();
    for (const headers of attempts) {
      const res = await fetch(base + '/v1/status', { headers });
      assert.equal(res.status, 401, JSON.stringify(headers).slice(0, 30));
      assert.equal(res.headers.get('www-authenticate'), 'Bearer');
      assertSafeHeaders(res);
      bodies.add(await res.text());
    }
    assert.equal(bodies.size, 1, 'every refusal reads the same');
    assert.equal((await get('/v1/status', key)).status, 200, 'the real key works: ' + id);
  });

  it('ignores a key in the query string', async () => {
    await startServer();
    const { key } = newKey(['status:read']);
    for (const name of ['api_key', 'key', 'token', 'access_token']) {
      const res = await fetch(base + '/v1/status?' + name + '=' + encodeURIComponent(key));
      assert.equal(res.status, 401, name);
    }
  });

  it('answers 403 when the key lacks the scope', async () => {
    await startServer();
    const statusOnly = newKey(['status:read']).key;
    const runOnly = newKey(['commands:run']).key;
    const readOnly = newKey(['commands:read']).key;
    assert.equal((await post(statusOnly, { command: 'ls' })).status, 403);
    assert.equal((await post(readOnly, { command: 'ls' })).status, 403, 'commands:read cannot run');
    assert.equal((await get('/v1/commands', statusOnly)).status, 403);
    assert.equal((await get('/v1/status', runOnly)).status, 403);
    const metrics = await get('/v1/metrics', statusOnly);
    assert.equal(metrics.status, 403);
    assertSafeHeaders(metrics);
    assert.match(((await metrics.json()) as { message: string }).message, /metrics:read/);
  });

  it('rate-limits per key with 429 and Retry-After; another key is unaffected', async () => {
    await startServer({ requestsPerMinute: 2 });
    const a = newKey(['status:read'], 'a').key;
    const b = newKey(['status:read'], 'b').key;
    assert.equal((await get('/v1/status', a)).status, 200);
    assert.equal((await get('/v1/status', a)).status, 200);
    const limited = await get('/v1/status', a);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assertSafeHeaders(limited);
    assert.equal((await get('/v1/status', b)).status, 200);
  });
});

describe('API routes', () => {
  it('404 for unknown paths, 405 with Allow for the wrong method, and no approve route', async () => {
    await startServer();
    const { key } = newKey(['commands:run', 'commands:read', 'status:read', 'metrics:read']);
    for (const pathname of ['/', '/v1', '/v1/ping', '/v1/api-keys', '/v1/commands/', '/v1/commands/x', '/v1/approvals']) {
      assert.equal((await get(pathname, key)).status, 404, pathname);
    }
    const first = (await (await post(key, { command: 'ls' })).json()) as { id: string };
    for (const pathname of ['/v1/commands/' + first.id + '/approve', '/v1/approve', '/v1/commands/' + first.id + '/deny']) {
      const res = await fetch(base + pathname, { method: 'POST', headers: { ...auth(key), 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 404, pathname);
    }
    const del = await fetch(base + '/v1/commands', { method: 'DELETE', headers: auth(key) });
    assert.equal(del.status, 405);
    assert.equal(del.headers.get('allow'), 'GET, POST');
    const putStatus = await fetch(base + '/v1/status', { method: 'PUT', headers: auth(key) });
    assert.equal(putStatus.status, 405);
    assert.equal(putStatus.headers.get('allow'), 'GET');
    const options = await fetch(base + '/v1/commands', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(options.status, 405, 'no CORS preflight');
    assertSafeHeaders(options);
  });

  it('GET /v1/status shows version, uptime, plan and agents, and no path or secret', async () => {
    await startServer();
    const { key } = newKey(['status:read']);
    const res = await get('/v1/status', key);
    assert.equal(res.status, 200);
    assertSafeHeaders(res);
    const body = (await res.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['agents', 'busy', 'pendingApprovals', 'plan', 'uptimeSeconds', 'version']);
    assert.equal(body['version'], '9.9.9');
    assert.equal(body['plan'], 'pro');
    assert.ok((body['uptimeSeconds'] as number) >= 4);
    assert.equal(JSON.stringify(body).includes(workspace), false);
  });

  it('GET /v1/metrics returns the snapshot, or 503 when there is none', async () => {
    let outcome: MetricsOutcome = METRICS;
    await startServer({ metrics: async () => outcome });
    const { key } = newKey(['metrics:read']);
    const ok = await get('/v1/metrics', key);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), METRICS.status === 'metrics' ? METRICS.snapshot : undefined);
    outcome = { status: 'refused', reason: 'not_configured', message: 'No Datadog server.' };
    const refused = await get('/v1/metrics', key);
    assert.equal(refused.status, 503);
    assert.deepEqual(await refused.json(), { error: 'not_configured', message: 'No Datadog server.' });
  });
});

describe('POST /v1/commands', () => {
  it('runs through handleCommand as api:<keyId> and returns the result', async () => {
    const daemon = new FakeDaemon(() => completed('built'));
    await startServer({ daemon });
    const { key, id } = newKey(['commands:run', 'commands:read']);
    const res = await post(key, { command: '  build the api  ' });
    assert.equal(res.status, 200);
    assertSafeHeaders(res);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(daemon.calls.length, 1);
    assert.equal(daemon.calls[0]?.owner, 'api:' + id);
    assert.equal(daemon.calls[0]?.owner, apiOwner(id));
    assert.equal(daemon.calls[0]?.text, 'build the api');
    assert.equal(body['status'], 'completed');
    assert.equal(body['success'], true);
    assert.equal(body['exitCode'], 0);
    assert.equal(body['output'], 'built');
    assert.match(String(body['id']), /^cmd_/);

    const polled = await get('/v1/commands/' + String(body['id']), key);
    assert.equal(polled.status, 200);
    assert.equal(((await polled.json()) as Record<string, unknown>)['output'], 'built');
  });

  it('leaves output out for a key without commands:read', async () => {
    await startServer({ daemon: new FakeDaemon(() => completed('secret stuff')) });
    const { key } = newKey(['commands:run']);
    const body = (await (await post(key, { command: 'ls' })).json()) as Record<string, unknown>;
    assert.equal(body['status'], 'completed');
    assert.equal(body['output'], undefined);
    assert.equal(body['outputOmitted'], true);
    const list = (await (await get('/v1/commands', key)).json()) as { commands: Array<Record<string, unknown>> };
    assert.equal(list.commands[0]?.['output'], undefined);
    assert.equal(JSON.stringify(list).includes('secret stuff'), false);
  });

  it('redacts secrets in output, the request and reasons', async () => {
    await startServer({
      daemon: new FakeDaemon(() => ({ status: 'failed', command: 'env', description: 'Print ' + LEAKED, attempts: 1, exitCode: 1, reason: 'not_auto_fixable', message: 'saw ' + LEAKED, output: 'OPENAI_API_KEY=' + LEAKED, patches: [] })),
    });
    const { key } = newKey(['commands:run', 'commands:read']);
    const res = await post(key, { command: 'print ' + LEAKED });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.equal(text.includes(LEAKED), false);
    assert.ok(text.includes('[REDACTED]'));
    const list = await (await get('/v1/commands', key)).text();
    assert.equal(list.includes(LEAKED), false);
  });

  it('refuses a body that is not JSON (415), too large (413), invalid (400) or has extra fields (400)', async () => {
    const daemon = new FakeDaemon();
    await startServer({ daemon });
    const { key } = newKey(['commands:run']);
    assert.equal((await post(key, 'command=ls', { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await post(key, { command: 'x'.repeat(17 * 1024) })).status, 413);
    assert.equal((await post(key, '{nope')).status, 400);
    assert.equal((await post(key, '[1]')).status, 400);
    assert.equal((await post(key, { command: 'ls', approved: true })).status, 400, 'approved is not a field');
    assert.equal((await post(key, { command: 'ls', skipHITL: true })).status, 400);
    assert.equal((await post(key, { command: '' })).status, 400);
    assert.equal((await post(key, { command: 'a' + String.fromCharCode(10) + 'b' })).status, 400);
    assert.equal(daemon.calls.length, 0);
  });

  it('maps refusals to their status codes', async () => {
    const answers: CommandResult[] = [
      { status: 'rejected', reason: 'blocked by policy' },
      { status: 'limit_reached', message: 'Free tier used up.' },
      { status: 'busy', reason: 'running' },
      { status: 'error', reason: 'model down' },
    ];
    await startServer({ daemon: new FakeDaemon(() => answers.shift() ?? completed()) });
    const { key } = newKey(['commands:run']);
    assert.deepEqual(
      [await post(key, { command: 'a' }), await post(key, { command: 'b' }), await post(key, { command: 'c' }), await post(key, { command: 'd' })].map((r) => r.status),
      [422, 402, 409, 500],
    );
  });

  it('answers 202 with the id when the command outlasts the response timeout, then the poll has the result', async () => {
    let release: (() => void) | undefined;
    const done = new Promise<void>((resolve) => { release = resolve; });
    await startServer({ responseTimeoutMs: 50, daemon: new FakeDaemon(async () => { await done; return completed('late'); }) });
    const { key } = newKey(['commands:run', 'commands:read']);
    const res = await post(key, { command: 'long build' });
    assert.equal(res.status, 202);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body['status'], 'running');
    assert.equal(res.headers.get('location'), '/v1/commands/' + String(body['id']));
    assert.equal((await post(key, { command: 'another' })).status, 409, 'one API command at a time');
    release?.();
    await waitFor(async () => ((await (await get('/v1/commands/' + String(body['id']), key)).json()) as Record<string, unknown>)['status'] === 'completed');
  });
});

describe('approvals: an API key can never approve', () => {
  it('answers 202 approval_required, sends it to the owner, and the poll shows what the person decided', async () => {
    const asked: Array<{ result: ApprovalRequiredResult; by: string; settle: (o: ApprovalOutcome) => void }> = [];
    const daemon = new FakeDaemon((text) => approvalResult(text === 'second' ? 'appr-2' : 'appr-1'));
    await startServer({
      daemon,
      approvers: () => [{ owner: 42 }],
      requestApproval: (result, by) => new Promise((resolve) => asked.push({ result, by, settle: resolve })),
    });
    const { key, id } = newKey(['commands:run', 'commands:read'], 'deploy bot');

    const res = await post(key, { command: 'delete the build folder' });
    assert.equal(res.status, 202);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body['status'], 'approval_required');
    assert.equal(body['approvalId'], 'appr-1');
    assert.match(String(body['message']), /cannot approve/);
    assert.equal(daemon.calls[0]?.owner, 'api:' + id);
    assert.deepEqual(daemon.calls[0]?.delegates.map((d) => d.owner), [42], 'the owner is the delegate, never the key');
    assert.equal(asked.length, 1);
    assert.match(asked[0]?.by ?? '', /deploy bot/);

    asked[0]?.settle(completed('deleted'));
    await waitFor(async () => ((await (await get('/v1/commands/' + String(body['id']), key)).json()) as Record<string, unknown>)['status'] === 'completed');
    const after = (await (await get('/v1/commands/' + String(body['id']), key)).json()) as Record<string, unknown>;
    assert.equal(after['output'], 'deleted');

    const second = (await (await post(key, { command: 'second' })).json()) as Record<string, unknown>;
    asked[1]?.settle('denied');
    await waitFor(async () => ((await (await get('/v1/commands/' + String(second['id']), key)).json()) as Record<string, unknown>)['status'] === 'denied');
  });

  it('shows expired once the approval runs out, and says when nobody can approve', async () => {
    let now = Date.now();
    await startServer({
      now: () => now,
      daemon: new FakeDaemon(() => approvalResult('appr-x', now + 1_000)),
      approvers: () => [],
      requestApproval: () => { throw new Error('not called without approvers'); },
    });
    const { key } = newKey(['commands:run']);
    const body = (await (await post(key, { command: 'drop it' })).json()) as Record<string, unknown>;
    assert.equal(body['status'], 'approval_required');
    assert.match(String(body['message']), /Nobody is set up to receive it/);
    now += 2_000;
    const later = (await (await get('/v1/commands/' + String(body['id']), key)).json()) as Record<string, unknown>;
    assert.equal(later['status'], 'expired');
  });

  it('with the real daemon: approve() as api:<keyId> is refused and the approval stays for the owner', async () => {
    const config = realConfig();
    const parsed: ParsedCommand = {
      action: 'exec', target: 'build', command: 'node ok.js', isDestructive: true, description: 'Delete the build.', requiresApproval: true,
    };
    const supervisor = { parseCommand: async () => parsed, generatePatch: async () => undefined, chooseTool: async () => '{}' };
    fs.writeFileSync(path.join(workspace, 'ok.js'), 'console.log("ran")');
    const daemon = new VigylDaemon(config, { supervisor: supervisor as unknown as Supervisor, stateDir: path.join(workspace, '.vigyl') });
    await daemon.start();
    try {
      let asked: ApprovalRequiredResult | undefined;
      await startServer({
        daemon: { handleCommand: (text, progress, options) => daemon.handleCommand(text, progress, options) },
        approvers: () => [{ owner: 7 }],
        requestApproval: (result) => { asked = result; return new Promise(() => undefined); },
      });
      const { key, id } = newKey(['commands:run', 'commands:read']);
      const res = await post(key, { command: 'delete the build' });
      assert.equal(res.status, 202);
      const body = (await res.json()) as Record<string, unknown>;
      const approvalId = String(body['approvalId']);
      assert.equal(asked?.approvalId, approvalId);

      const byKey = await daemon.approve(approvalId, () => undefined, { owner: apiOwner(id) });
      assert.equal(byKey.status, 'rejected');
      assert.ok(daemon.peekApproval(approvalId), 'still pending after the key tried');
      assert.equal(daemon.status.pendingApprovals, 1);

      const byOwner = await daemon.approve(approvalId, () => undefined, { owner: 7 });
      assert.equal(byOwner.status, 'completed');
    } finally {
      await daemon.stop();
    }
  });
});

describe('ApprovalStore and api: owners', () => {
  it('refuses a claim by any api: owner, even the requester, without consuming it', () => {
    const store = new ApprovalStore<string>(60, (s) => s);
    const own = store.create('x', ['r'], 'api:key_AAAAAAAAAAAA', [{ owner: 1 }]);
    assert.deepEqual(store.claim(own.id, 'api:key_AAAAAAAAAAAA'), { ok: false, failure: 'wrong_owner' });
    assert.deepEqual(store.claim(own.id, 'api:key_BBBBBBBBBBBB'), { ok: false, failure: 'wrong_owner' });
    assert.ok(store.peek(own.id));
    assert.equal(store.claim(own.id, 1).ok, true);
    const other = store.create('y', ['r'], 5);
    assert.deepEqual(store.claim(other.id, 'api:key_AAAAAAAAAAAA'), { ok: false, failure: 'wrong_owner' });
  });
});

describe('GET /v1/commands', () => {
  it("lists only the key's own commands, newest first, and another key's id is 404", async () => {
    await startServer({ daemon: new FakeDaemon((text) => completed('out ' + text)) });
    const a = newKey(['commands:run', 'commands:read'], 'a');
    const b = newKey(['commands:run', 'commands:read'], 'b');
    const first = (await (await post(a.key, { command: 'one' })).json()) as Record<string, unknown>;
    await post(a.key, { command: 'two' });
    const theirs = (await (await post(b.key, { command: 'three' })).json()) as Record<string, unknown>;

    const list = (await (await get('/v1/commands', a.key)).json()) as { commands: Array<Record<string, unknown>> };
    assert.deepEqual(list.commands.map((c) => c['request']), ['two', 'one']);
    assert.equal((await get('/v1/commands/' + String(theirs['id']), a.key)).status, 404);
    assert.equal((await get('/v1/commands/' + String(first['id']), b.key)).status, 404);
    assert.equal((await get('/v1/commands/cmd_' + 'A'.repeat(16), a.key)).status, 404);
    assert.equal((await get('/v1/commands/' + String(first['id']), a.key)).status, 200);
  });
});

function realConfig(): VigylConfig {
  return {
    workspace_root: workspace,
    telegram: { bot_token: '1:x', allowed_chat_ids: [7] },
    provider: 'anthropic',
    anthropic: { api_key: 'sk-ant-test', model: 'claude-haiku-4-5' },
    billing: { url: 'https://billing.example', free_command_limit: 100, upgrade_url: 'https://vigyl.example/pricing' },
    mcp_servers: [],
    ws: { enabled: false, port: 8472, host: '127.0.0.1' },
    relay: { enabled: false, url: '' },
    dashboard: { enabled: false, port: 8473, terminal: false },
    webhooks: { enabled: false, host: '127.0.0.1', port: 8474 },
    api: { enabled: true, host: '127.0.0.1', port: 8475, requests_per_minute: 60 },
    analyze: { paths: [], watch: { enabled: false, files: [], max_alerts_per_minute: 3 } },
    escalation: { pagerduty: { enabled: false, max_per_hour: 10, routing_key: '' } },
    metrics: { datadog: { enabled: false, cache_seconds: 60, queries: [] } },
    saml: { enabled: false, idp: {}, allowed_email_domains: [], admin_emails: [], required: false, session_hours: 8 },
    slack: { enabled: false, bot_token: '', app_token: '', allowed_user_ids: [], allowed_channel_ids: [], team_id: '', trigger_prefix: '!vigyl', notify_channel_id: '' },
    hitl: { require_for: ['production', 'delete', 'push'], timeout_seconds: 300 },
    self_heal: { enabled: false, max_retries: 3, context_lines: 80 },
    monitor: {
      enabled: false, interval_seconds: 300, cooldown_seconds: 3600, cpu_percent: 90, memory_percent: 90, disk_percent: 85, services: [],
      anomaly: { enabled: false, window_samples: 100, min_samples: 20, warn_sigma: 3, critical_sigma: 4, consecutive: 2, cooldown_minutes: 30 },
    },
    audit: { retention_days: 365 },
    incidents: { default_severity: 'SEV3', timeline_lead_minutes: 30, memory: { embeddings: false }, status_updates: { slack_webhook_url: '', webhook_url: '', next_update_minutes: 30 } },
    status_page: { title: 'Service status', history_days: 90, services: [] },
    daemon: { log_level: 'error', log_retention_days: 7 },
  };
}

describe('paid:read (part 3 feature 181)', () => {
  it('reaches only the read-only /v1/paid/* capabilities, GET only, and nothing else', async () => {
    const daemon = new FakeDaemon();
    await startServer({ daemon });
    const paid = newKey(['paid:read']).key;
    const status = await get('/v1/paid/status', paid);
    assert.equal(status.status, 200);
    assert.equal(((await status.json()) as { version: string }).version, '9.9.9');
    assert.equal((await get('/v1/paid/metrics', paid)).status, 200);
    // A paid key can run nothing, read no commands and use no other route.
    assert.equal((await post(paid, { command: 'rm -rf build' })).status, 403);
    assert.equal((await get('/v1/commands', paid)).status, 403);
    assert.equal((await get('/v1/status', paid)).status, 403);
    assert.equal((await fetch(base + '/v1/paid/status', { method: 'POST', headers: auth(paid) })).status, 405);
    assert.equal((await get('/v1/paid/restart', paid)).status, 404);
    assert.equal(daemon.calls.length, 0, 'no command reached the daemon');
    // And other keys cannot use the paid routes.
    assert.equal((await get('/v1/paid/status', newKey(['status:read']).key)).status, 403);
  });
});
