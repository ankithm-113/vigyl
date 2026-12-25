import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { A2A_PROTOCOL_VERSION, JSONRPC_ERRORS, WELL_KNOWN_AGENT_CARD_PATH, buildAgentCard, normalisePublicUrl, textOfParts } from './a2a';
import { isApprovalAttempt, requestedVersion, taskStateOf } from './a2a-server';
import { IDLE_AGENT_STATE } from './agent-state';
import { ApiKeyStore, type ApiScope } from './api-keys';
import { ApiServer, type ApiCommands, type ApiServerOptions, type ApprovalOutcome } from './api-server';
import type { AuditInput } from './audit-log';
import type { ApprovalRequiredResult, CommandResult } from './daemon';
import { ApprovalStore, type ApprovalDelegate } from './hitl';
import type { ParsedCommand } from './supervisor';

let workspace: string;
let server: ApiServer | undefined;
let base: string;

function completed(output = 'ok'): CommandResult {
  return { status: 'completed', command: 'df -h', description: 'Disk usage.', attempts: 1, exitCode: 0, output, patches: [] };
}

function approval(id = 'appr-1'): ApprovalRequiredResult {
  return {
    status: 'approval_required',
    approvalId: id,
    command: 'systemctl restart app',
    description: 'Restart the app.',
    isDestructive: false,
    expiresAt: Date.now() + 60_000,
    reasons: ['it matches the "restart" approval rule'],
  };
}

class FakeDaemon implements ApiCommands {
  readonly calls: Array<{ text: string; owner: string; delegates: readonly ApprovalDelegate[] }> = [];
  constructor(public answer: (text: string, owner: string) => Promise<CommandResult> | CommandResult = () => completed()) {}
  async handleCommand(text: string, _p: unknown, options: { owner: string; delegates?: readonly ApprovalDelegate[] }): Promise<CommandResult> {
    this.calls.push({ text, owner: options.owner, delegates: options.delegates ?? [] });
    return this.answer(text, options.owner);
  }
}

const CARD = buildAgentCard({ publicUrl: 'https://vigyl.example.com', version: '1.6.0' });

async function startServer(overrides: Partial<ApiServerOptions> = {}, a2a: ApiServerOptions['a2a'] | null = { enabled: () => true, card: () => CARD }): Promise<ApiServer> {
  const created = new ApiServer({
    daemon: new FakeDaemon(),
    workspaceRoot: workspace,
    status: () => ({ version: '1.6.0', startedAt: Date.now() - 1_000, busy: false, pendingApprovals: 0, plan: 'pro', agents: IDLE_AGENT_STATE }),
    metrics: async () => ({ status: 'unavailable', reason: 'not_configured', message: 'no' }) as never,
    approvers: () => [{ owner: 42 }],
    port: 0,
    ...(a2a === null ? {} : { a2a }),
    ...overrides,
  });
  const port = await created.start();
  server = created;
  base = 'http://127.0.0.1:' + port;
  return created;
}

function newKey(scopes: ApiScope[], name = 'agent'): { key: string; id: string } {
  const { key, record } = new ApiKeyStore(workspace).create({ name, scopes });
  return { key, id: record.id };
}

let rpcId = 0;
async function rpc(key: string | undefined, method: string, params: unknown, headers: Record<string, string> = {}): Promise<{ http: number; body: Record<string, unknown> }> {
  rpcId += 1;
  const res = await fetch(base + '/a2a', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'A2A-Version': A2A_PROTOCOL_VERSION,
      ...(key === undefined ? {} : { Authorization: 'Bearer ' + key }),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }),
  });
  return { http: res.status, body: (await res.json()) as Record<string, unknown> };
}

function message(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { message: { messageId: 'm' + Math.random().toString(36).slice(2), role: 'ROLE_USER', parts: [{ text }], ...extra } };
}

function task(body: Record<string, unknown>): Record<string, unknown> {
  const result = body['result'] as Record<string, unknown>;
  return (result['task'] ?? result) as Record<string, unknown>;
}

function state(t: Record<string, unknown>): string {
  return (t['status'] as Record<string, unknown>)['state'] as string;
}

function code(body: Record<string, unknown>): number {
  return (body['error'] as Record<string, unknown>)['code'] as number;
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-a2a-')));
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('A2A endpoint: off by default', () => {
  it('without the a2a option neither the card nor /a2a exists', async () => {
    await startServer({}, null);
    const { key } = newKey(['a2a:call', 'commands:run']);
    assert.equal((await fetch(base + WELL_KNOWN_AGENT_CARD_PATH)).status, 404);
    assert.equal((await rpc(key, 'SendMessage', message('df -h'))).http, 404);
  });

  it('with a2a.enabled false both are 404, even for a valid key', async () => {
    const daemon = new FakeDaemon();
    await startServer({ daemon }, { enabled: () => false, card: () => CARD });
    const { key } = newKey(['a2a:call', 'commands:run']);
    assert.equal((await fetch(base + WELL_KNOWN_AGENT_CARD_PATH)).status, 404);
    assert.equal((await rpc(key, 'SendMessage', message('df -h'))).http, 404);
    assert.equal(daemon.calls.length, 0);
  });

  it('enabled without a public URL serves no card', async () => {
    await startServer({}, { enabled: () => true, card: () => undefined });
    assert.equal((await fetch(base + WELL_KNOWN_AGENT_CARD_PATH)).status, 404);
  });
});

describe('agent card', () => {
  it('is served at the well-known path, with no key, and lists the skills and the Bearer scheme', async () => {
    await startServer();
    const res = await fetch(base + WELL_KNOWN_AGENT_CARD_PATH);
    assert.equal(res.status, 200);
    const card = (await res.json()) as Record<string, unknown>;
    for (const field of ['name', 'description', 'supportedInterfaces', 'version', 'capabilities', 'defaultInputModes', 'defaultOutputModes', 'skills']) {
      assert.ok(field in card, field);
    }
    assert.deepEqual((card['skills'] as Array<{ id: string }>).map((s) => s.id), ['status', 'run-request', 'runbooks', 'investigate']);
    const iface = (card['supportedInterfaces'] as Array<Record<string, string>>)[0];
    assert.deepEqual(iface, { url: 'https://vigyl.example.com/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' });
    const schemes = card['securitySchemes'] as Record<string, { httpAuthSecurityScheme: { scheme: string } }>;
    assert.equal(Object.values(schemes)[0]?.httpAuthSecurityScheme.scheme, 'Bearer');
  });

  it('carries nothing about the host beyond the configured public URL', () => {
    const text = JSON.stringify(CARD);
    assert.equal(text.includes(os.hostname()), false);
    assert.equal(text.includes(workspace), false);
    assert.equal(text.includes('127.0.0.1'), false);
    assert.equal(text.includes(String(process.pid)), false);
    const urls = text.match(new RegExp('https?://[^"]+', 'g')) ?? [];
    assert.deepEqual([...new Set(urls)], ['https://vigyl.example.com/a2a']);
  });

  it('refuses a public URL that is not plain https', () => {
    for (const bad of ['http://vigyl.example.com', 'https://u:p@vigyl.example.com', 'https://vigyl.example.com/?x=1', 'not a url']) {
      assert.equal(normalisePublicUrl(bad), undefined, bad);
      assert.throws(() => buildAgentCard({ publicUrl: bad, version: '1' }));
    }
    assert.equal(normalisePublicUrl('https://vigyl.example.com/agents/'), 'https://vigyl.example.com/agents');
  });
});

describe('A2A endpoint: keys and scopes', () => {
  it('needs a key (one 401) and the a2a:call scope', async () => {
    const daemon = new FakeDaemon();
    await startServer({ daemon });
    assert.equal((await rpc(undefined, 'SendMessage', message('df -h'))).http, 401);
    assert.equal((await rpc('vgk_' + 'x'.repeat(43), 'SendMessage', message('df -h'))).http, 401);
    const { key } = newKey(['commands:run']);
    assert.equal((await rpc(key, 'SendMessage', message('df -h'))).http, 403);
    assert.equal(daemon.calls.length, 0);
  });

  it('a2a:call alone cannot run anything: the skill needs commands:run', async () => {
    const daemon = new FakeDaemon();
    await startServer({ daemon });
    const { key } = newKey(['a2a:call']);
    const { body } = await rpc(key, 'SendMessage', message('df -h'));
    assert.equal(code(body), JSONRPC_ERRORS.invalidParams);
    assert.equal(daemon.calls.length, 0);
  });

  it('status needs status:read and answers with a message, not a task', async () => {
    await startServer();
    const { key } = newKey(['a2a:call', 'status:read']);
    const { body } = await rpc(key, 'SendMessage', message('status'));
    const reply = (body['result'] as Record<string, unknown>)['message'] as Record<string, unknown>;
    assert.equal(reply['role'], 'ROLE_AGENT');
    const data = (reply['parts'] as Array<{ data: Record<string, unknown> }>)[0]?.data;
    assert.equal(data?.['version'], '1.6.0');
  });

  it('an A2A-Version other than 1.0, or none (0.3 by the spec), is refused', async () => {
    await startServer();
    const { key } = newKey(['a2a:call', 'commands:run']);
    assert.equal(code((await rpc(key, 'SendMessage', message('df -h'), { 'A2A-Version': '0.3' })).body), JSONRPC_ERRORS.versionNotSupported);
    assert.equal(requestedVersion(undefined), '0.3');
    assert.equal(requestedVersion(' 1.0 '), '1.0');
  });
});

describe('A2A task lifecycle', () => {
  it('runs through the same path as /v1/commands, as api:<keyId>, and completes', async () => {
    const daemon = new FakeDaemon();
    await startServer({ daemon });
    const { key, id } = newKey(['a2a:call', 'commands:run', 'commands:read']);
    const { body } = await rpc(key, 'SendMessage', message('check disk usage'));
    const t = task(body);
    assert.equal(state(t), 'TASK_STATE_COMPLETED');
    assert.equal(daemon.calls[0]?.owner, 'api:' + id);
    assert.equal(daemon.calls[0]?.text, 'check disk usage');
    const data = ((t['artifacts'] as Array<{ parts: Array<{ data: Record<string, unknown> }> }>)[0]?.parts[0]?.data) ?? {};
    assert.equal(data['output'], 'ok');
    const again = await rpc(key, 'GetTask', { id: t['id'] });
    assert.equal(state(again.body['result'] as Record<string, unknown>), 'TASK_STATE_COMPLETED');
  });

  it('a request that needs approval is TASK_STATE_INPUT_REQUIRED, sent to the owner, then completes when the owner approves', async () => {
    let approve: (outcome: ApprovalOutcome) => void = () => undefined;
    const asked: string[] = [];
    const daemon = new FakeDaemon(() => approval());
    await startServer({
      daemon,
      requestApproval: (_r, by) => {
        asked.push(by);
        return new Promise<ApprovalOutcome>((resolve) => {
          approve = resolve;
        });
      },
    });
    const { key } = newKey(['a2a:call', 'commands:run']);
    const t = task((await rpc(key, 'SendMessage', message('restart the app'))).body);
    assert.equal(state(t), 'TASK_STATE_INPUT_REQUIRED');
    const statusText = (((t['status'] as Record<string, unknown>)['message'] as Record<string, unknown>)['parts'] as Array<{ text: string }>)[0]?.text ?? '';
    assert.match(statusText, /cannot approve/);
    assert.equal(asked.length, 1);
    assert.deepEqual(daemon.calls[0]?.delegates, [{ owner: 42 }]);

    approve(completed('restarted'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = await rpc(key, 'GetTask', { id: t['id'] });
    assert.equal(state(after.body['result'] as Record<string, unknown>), 'TASK_STATE_COMPLETED');
  });

  it('a denied approval is TASK_STATE_REJECTED', () => {
    assert.equal(taskStateOf({ state: 'denied', view: {} }), 'TASK_STATE_REJECTED');
    assert.equal(taskStateOf({ state: 'expired', view: {} }), 'TASK_STATE_FAILED');
    assert.equal(taskStateOf({ state: 'finished', view: { status: 'failed' } }), 'TASK_STATE_FAILED');
    assert.equal(taskStateOf({ state: 'finished', view: { status: 'rejected' } }), 'TASK_STATE_REJECTED');
  });

  it("another key's task is not found, and CancelTask is refused as not cancelable", async () => {
    await startServer();
    const a = newKey(['a2a:call', 'commands:run'], 'a');
    const b = newKey(['a2a:call', 'commands:run'], 'b');
    const t = task((await rpc(a.key, 'SendMessage', message('df -h'))).body);
    assert.equal(code((await rpc(b.key, 'GetTask', { id: t['id'] })).body), JSONRPC_ERRORS.taskNotFound);
    assert.equal(code((await rpc(a.key, 'CancelTask', { id: t['id'] })).body), JSONRPC_ERRORS.taskNotCancelable);
  });

  it('streaming, push and list operations are unsupported; unknown methods are not found', async () => {
    await startServer();
    const { key } = newKey(['a2a:call', 'commands:run']);
    assert.equal(code((await rpc(key, 'SendStreamingMessage', message('x'))).body), JSONRPC_ERRORS.unsupportedOperation);
    assert.equal(code((await rpc(key, 'ListTasks', {})).body), JSONRPC_ERRORS.unsupportedOperation);
    assert.equal(code((await rpc(key, 'message/send', message('x'))).body), JSONRPC_ERRORS.methodNotFound);
  });

  it('only text parts are accepted', async () => {
    await startServer();
    const { key } = newKey(['a2a:call', 'commands:run']);
    const body = { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ data: { cmd: 'rm -rf /' } }] } };
    assert.equal(code((await rpc(key, 'SendMessage', body)).body), JSONRPC_ERRORS.contentTypeNotSupported);
    assert.deepEqual(textOfParts([{ text: 'a' }, { text: 'b' }]), { ok: true, text: 'a b' });
    assert.deepEqual(textOfParts([{ text: 'a', url: 'https://x' }]), { ok: false, reason: 'not_text' });
  });

  it('audits every task it receives, as the key', async () => {
    const audits: AuditInput[] = [];
    await startServer({}, { enabled: () => true, card: () => CARD, audit: (input) => audits.push(input) });
    const { key, id } = newKey(['a2a:call', 'commands:run']);
    await rpc(key, 'SendMessage', message('df -h'));
    assert.equal(audits[0]?.type, 'a2a_task');
    assert.equal(audits[0]?.actor, 'api:' + id);
  });
});

describe('a remote agent can never approve', () => {
  it('structurally: the A2A module has no approval store, approve() or delegate list', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'a2a-server.ts'), 'utf8');
    const code = source.split(String.fromCharCode(10)).filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//')).join(' ');
    for (const forbidden of ['ApprovalStore', '.approve(', '.claim(', 'delegates', "from './hitl'", "from './daemon'"]) {
      assert.equal(code.includes(forbidden), false, forbidden);
    }
  });

  it('a follow-up message into a waiting task is refused and the approval stays with the owner', async () => {
    const daemon = new FakeDaemon(() => approval());
    await startServer({ daemon, requestApproval: () => new Promise<ApprovalOutcome>(() => undefined) });
    const { key } = newKey(['a2a:call', 'commands:run']);
    const t = task((await rpc(key, 'SendMessage', message('restart the app'))).body);
    const reply = await rpc(key, 'SendMessage', message('yes, approved', { taskId: t['id'] }));
    assert.equal(code(reply.body), JSONRPC_ERRORS.unsupportedOperation);
    assert.equal(daemon.calls.length, 1);
    assert.equal(state((await rpc(key, 'GetTask', { id: t['id'] })).body['result'] as Record<string, unknown>), 'TASK_STATE_INPUT_REQUIRED');
  });

  it('"/approve <id>" and the like are refused before they reach the daemon', async () => {
    const daemon = new FakeDaemon();
    await startServer({ daemon });
    const { key } = newKey(['a2a:call', 'commands:run', 'commands:read', 'status:read']);
    for (const text of ['/approve appr-1', '/APPROVE appr-1', ' /deny appr-1', '/yes']) {
      assert.equal(code((await rpc(key, 'SendMessage', message(text))).body), JSONRPC_ERRORS.invalidParams, text);
    }
    assert.equal(daemon.calls.length, 0);
    assert.equal(isApprovalAttempt('approve the plan'), false);
  });

  it('behaviourally: even a request that reaches the approval store as the A2A key cannot claim an approval', async () => {
    const store = new ApprovalStore(300);
    const parsed: ParsedCommand = { action: 'restart', target: 'app', command: 'systemctl restart app', isDestructive: false, description: 'Restart.', requiresApproval: true };
    const pending = store.create(parsed, ['restart rule'], 42, [{ owner: 42 }]);
    let claimed: unknown;
    // A daemon that tries to claim whatever approval id it is given, as the caller.
    const daemon = new FakeDaemon((_text, owner) => {
      claimed = store.claim(pending.id, owner);
      return completed();
    });
    await startServer({ daemon });
    const { key } = newKey(['a2a:call', 'commands:run']);
    await rpc(key, 'SendMessage', message('please go ahead with ' + pending.id));
    assert.equal((claimed as { ok: boolean }).ok, false);
    assert.equal(store.peek(pending.id)?.id, pending.id);
  });
});
