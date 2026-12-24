/**
 * Workflows: the expression language (and that it never runs code), the
 * shape and risk validation (a destructive step makes a workflow invalid),
 * the engine (read runs, write waits, run-time refusal), and the service
 * (approval, expiry, history, triggers).
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { CommandResult } from './daemon';
import type { McpTool, McpToolCall } from './mcp-guy';
import { SecurityLayer } from './security';
import type { AuditInput } from './audit-log';
import { parseRunbook, runbooksDir, type Runbook } from './runbooks';
import type { AutomationNotice } from './schedules';
import {
  WORKFLOW_LIMITS,
  WorkflowService,
  evaluateCondition,
  parseCondition,
  parseWorkflowCommand,
  readRuns,
  runWorkflow,
  saveWorkflow,
  validateWorkflow,
  workflowsDir,
  type StepResult,
  type Workflow,
  type WorkflowRiskContext,
  type WorkflowRunDeps,
} from './workflows';

const NL = String.fromCharCode(10);
const BT = '`';
let workspace = '';
let security: SecurityLayer;

beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'vigyl-wf-')));
  security = new SecurityLayer(workspace);
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function tool(name: string, kind: 'read' | 'write' | 'destructive'): McpTool {
  return { name, description: name, serverId: 'ops', inputSchema: {}, readOnly: kind === 'read', destructive: kind === 'destructive' };
}

const TOOLS = new Map<string, McpTool>([
  ['ssl_check', tool('ssl_check', 'read')],
  ['k8s_restart', tool('k8s_restart', 'write')],
  ['db_drop_table', tool('db_drop_table', 'destructive')],
]);

function runbook(lines: string[]): Runbook {
  const parsed = parseRunbook(lines.join(NL));
  assert.ok(parsed.ok, parsed.ok ? '' : JSON.stringify(parsed.errors));
  return parsed.runbook;
}

const VERIFY = runbook(['---', 'id: backup-verify', '---', '# Verify backups', '1. [read] List: ' + BT + 'ssl_check {}' + BT]);
const WIPE = runbook(['---', 'id: wipe', '---', '# Wipe', '1. [read] List: ' + BT + 'ssl_check {}' + BT, '2. [destructive] Drop: ' + BT + 'db_drop_table {"t":"x"}' + BT]);

function context(tools: Map<string, McpTool> = TOOLS): WorkflowRiskContext {
  const runbooks = new Map([['backup-verify', VERIFY], ['wipe', WIPE]]);
  return { findTool: (name) => tools.get(name), triggers: [], security, loadRunbook: (id) => runbooks.get(id) };
}

describe('the expression language', () => {
  it('accepts exactly the four forms, with or without ${{ }}', () => {
    assert.deepEqual(parseCondition('steps.0.failed', 1), { ok: true, condition: { step: 0, test: 'failed' } });
    assert.deepEqual(parseCondition('${{ steps.1.ok }}', 2), { ok: true, condition: { step: 1, test: 'ok' } });
    assert.deepEqual(parseCondition('steps.0.skipped', 3), { ok: true, condition: { step: 0, test: 'skipped' } });
    assert.deepEqual(parseCondition('steps.2.output contains "disk full"', 3), { ok: true, condition: { step: 2, test: 'contains', text: 'disk full' } });
  });

  it('never evaluates code: injections are syntax errors, and nothing runs', () => {
    let exited = false;
    const realExit = process.exit;
    (process as unknown as { exit: () => void }).exit = () => {
      exited = true;
    };
    try {
      for (const bad of [
        'process.exit()',
        '${{ process.exit() }}',
        'steps.0.failed; process.exit()',
        'steps.0.failed && process.exit()',
        'steps.0.output contains "x"); process.exit(); ("',
        'steps.0.output contains "x" || true',
        'steps[0].failed',
        'steps.constructor.constructor("process.exit()")()',
        'require("child_process")',
        'steps.0.ok || steps.1.ok',
        '!steps.0.ok',
        'steps.0.failed == true',
        'steps.0.output contains x',
        '',
      ]) {
        const parsed = parseCondition(bad, 2);
        assert.equal(parsed.ok, false, bad);
      }
    } finally {
      (process as unknown as { exit: typeof realExit }).exit = realExit;
    }
    assert.equal(exited, false);
  });

  it('refers only to earlier steps', () => {
    assert.equal(parseCondition('steps.1.ok', 1).ok, false);
    assert.equal(parseCondition('steps.5.ok', 2).ok, false);
  });

  it('compares stored results only', () => {
    const results: StepResult[] = [
      { index: 0, run: 'a', risk: 'read', status: 'failed', output: 'Disk FULL on /var' },
      { index: 1, run: 'b', risk: 'read', status: 'ok' },
    ];
    assert.equal(evaluateCondition({ step: 0, test: 'failed' }, results), true);
    assert.equal(evaluateCondition({ step: 1, test: 'failed' }, results), false);
    assert.equal(evaluateCondition({ step: 0, test: 'contains', text: 'disk full' }, results), true, 'case-insensitive');
    assert.equal(evaluateCondition({ step: 3, test: 'ok' }, results), false, 'a step that did not run is not ok');
  });
});

const NIGHTLY = {
  name: 'nightly-ops',
  trigger: { cron: '0 2 * * *' },
  steps: [
    { run: 'runbook:backup-verify' },
    { if: '${{ steps.0.failed }}', run: 'notify.slack', with: { text: 'Backup verify failed' } },
    { run: 'tool:ssl_check', with: { host: 'example.com' } },
  ],
};

describe('validateWorkflow', () => {
  it('accepts the guide example (as JSON) and plans each step', () => {
    const v = validateWorkflow(NIGHTLY, context());
    assert.ok(v.ok, v.ok ? '' : v.errors.join('; '));
    assert.deepEqual(v.plan.map((p) => p.verdict), ['runs directly', 'runs directly', 'runs directly']);
  });

  it('a destructive step makes the whole workflow invalid', () => {
    const cases: unknown[] = [
      { name: 'a', steps: [{ run: 'tool:ssl_check' }, { run: 'tool:db_drop_table', with: { t: 'x' } }] },
      { name: 'b', steps: [{ run: 'runbook:wipe' }] },
      { name: 'c', steps: [{ run: 'request', with: { text: 'delete the old backups' } }] },
      { name: 'd', steps: [{ run: 'tool:s3_delete_bucket' }] },
    ];
    for (const raw of cases) {
      const v = validateWorkflow(raw, context());
      assert.equal(v.ok, false, JSON.stringify(raw));
      if (!v.ok) assert.ok(v.errors.some((e) => e.includes('destructive')), v.errors.join('; '));
    }
  });

  it('a write step is valid and asks first; a request step is decided by the daemon', () => {
    const v = validateWorkflow({ name: 'w', steps: [{ run: 'tool:k8s_restart', with: { deployment: 'api' } }, { run: 'request', with: { text: 'show disk usage' } }] }, context());
    assert.ok(v.ok);
    assert.deepEqual(v.plan.map((p) => p.verdict), ['asks a person first', 'daemon decides when it runs']);
  });

  it('reports shape errors precisely', () => {
    const v = validateWorkflow({ name: 'Bad Name', trigger: { cron: '61 * * * *' }, steps: [{ run: 'shell:rm' }, { run: 'wait', with: { seconds: 5000 } }, { if: 'steps.9.ok', run: 'notify.app', with: { text: 'x' } }], extra: 1 }, context());
    assert.equal(v.ok, false);
    if (v.ok) return;
    const all = v.errors.join(NL);
    for (const needle of ['unknown field(s): extra', 'name must be', 'trigger.cron', 'unknown run "shell:rm"', 'wait needs', 'steps[2].if']) assert.ok(all.includes(needle), needle);
  });

  it('a slash-command request is refused', () => {
    assert.equal(validateWorkflow({ name: 'x', steps: [{ run: 'request', with: { text: '/runbook run wipe' } }] }, context()).ok, false);
  });
});

function deps(overrides: Partial<WorkflowRunDeps> = {}, tools: Map<string, McpTool> = TOOLS): WorkflowRunDeps & { calls: McpToolCall[]; audits: AuditInput[]; slack: string[] } {
  const calls: McpToolCall[] = [];
  const audits: AuditInput[] = [];
  const slack: string[] = [];
  return {
    ...context(tools),
    calls,
    audits,
    slack,
    runShell: async () => ({ exitCode: 0, output: '' }),
    callTool: async (call) => {
      calls.push(call);
      return { isError: call.tool === 'ssl_check' && call.args['fail'] === true, text: 'ok ' + call.tool };
    },
    notifySlack: async (text) => {
      slack.push(text);
      return true;
    },
    notifyApp: () => undefined,
    requestApproval: async () => 'pending',
    audit: (input) => audits.push(input),
    actor: 'test',
    runId: 'r-test',
    sleep: async () => undefined,
    ...overrides,
  };
}

function wf(raw: unknown): Workflow {
  const v = validateWorkflow(raw, context());
  assert.ok(v.workflow, 'parsed');
  return v.workflow as Workflow;
}

describe('runWorkflow', () => {
  it('runs read steps, skips a false condition, and audits every step', async () => {
    const d = deps();
    const result = await runWorkflow(wf(NIGHTLY), d);
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.results.map((r) => r.status), ['ok', 'skipped', 'ok']);
    assert.equal(d.slack.length, 0);
    assert.equal(d.audits.filter((a) => a.type === 'workflow_step').length, 3);
  });

  it('a failed step does not stop the run, and the condition sees it', async () => {
    const d = deps();
    const result = await runWorkflow(wf({ name: 'x', steps: [{ run: 'tool:ssl_check', with: { fail: true } }, { if: 'steps.0.failed', run: 'notify.slack', with: { text: 'it failed' } }] }), d);
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.results.map((r) => r.status), ['failed', 'ok']);
    assert.equal(d.slack.length, 1);
  });

  it('a write step waits for approval and runs nothing until then', async () => {
    const d = deps();
    const result = await runWorkflow(wf({ name: 'x', steps: [{ run: 'tool:ssl_check' }, { run: 'tool:k8s_restart', with: { deployment: 'api' } }] }), d);
    assert.equal(result.status, 'waiting');
    assert.equal(result.index, 1);
    assert.deepEqual(d.calls.map((c) => c.tool), ['ssl_check']);
    const resumed = await runWorkflow(wf({ name: 'x', steps: [{ run: 'tool:ssl_check' }, { run: 'tool:k8s_restart', with: { deployment: 'api' } }] }), d, { startAt: 1, approvedIndex: 1, results: result.results.slice(0, 1) });
    assert.equal(resumed.status, 'ok');
    assert.deepEqual(d.calls.map((c) => c.tool), ['ssl_check', 'k8s_restart']);
  });

  it('refuses at run time a step that became destructive after it was saved', async () => {
    const workflow = wf({ name: 'x', steps: [{ run: 'tool:k8s_restart' }] });
    const changed = new Map(TOOLS);
    changed.set('k8s_restart', tool('k8s_restart', 'destructive'));
    let asked = false;
    const d = deps({ requestApproval: async () => { asked = true; return 'approved'; } }, changed);
    const result = await runWorkflow(workflow, d);
    assert.equal(result.status, 'refused');
    assert.equal(asked, false, 'not even offered for approval');
    assert.equal(d.calls.length, 0);
  });

  it('a request step cannot run without the daemon (the CLI)', async () => {
    const result = await runWorkflow(wf({ name: 'x', steps: [{ run: 'request', with: { text: 'show disk usage' } }] }), deps());
    assert.equal(result.status, 'refused');
  });
});

describe('parseWorkflowCommand', () => {
  it('reads the forms', () => {
    assert.deepEqual(parseWorkflowCommand('/workflow run nightly-ops --dry-run'), { action: 'run', name: 'nightly-ops', dryRun: true });
    assert.deepEqual(parseWorkflowCommand('/workflows'), { action: 'list' });
    assert.equal(parseWorkflowCommand('/workflow run ../x')?.action, 'usage');
    assert.equal(parseWorkflowCommand('/workflowx'), undefined);
  });
});

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

function writeWorkflow(raw: Record<string, unknown>): void {
  const saved = saveWorkflow(workspace, String(raw['name']), JSON.stringify(raw, null, 2), context());
  assert.ok(saved.ok, saved.ok ? '' : saved.errors.join('; '));
}

function writeRunbookFile(): void {
  const dir = runbooksDir(workspace);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'verify.md'), ['---', 'id: backup-verify', '---', '# Verify', '1. [read] List: ' + BT + 'ssl_check {}' + BT].join(NL), { mode: 0o600 });
}

function service(answer: (text: string) => CommandResult = () => ({ status: 'completed', command: 'df -h', description: 'disk', attempts: 1, exitCode: 0, output: 'fine', patches: [] })) {
  const notices: AutomationNotice[] = [];
  const calls: McpToolCall[] = [];
  const requests: Array<{ text: string; owner: unknown }> = [];
  // Approval expiry is on the real clock (ApprovalStore), so the service clock starts there too.
  const clock = { now: Date.now() };
  const svc = new WorkflowService({
    workspaceRoot: workspace,
    stateDir: path.join(workspace, '.vigyl'),
    timeoutSeconds: 300,
    riskContext: () => ({ findTool: (name) => TOOLS.get(name), triggers: [], security }),
    callTool: async (call) => {
      calls.push(call);
      return { isError: false, text: 'ok ' + call.tool };
    },
    runShell: async () => ({ exitCode: 0, output: '' }),
    runRequest: async (text, owner) => {
      requests.push({ text, owner });
      return answer(text);
    },
    deny: () => undefined,
    approvers: () => [{ owner: 99 }],
    notify: (notice) => notices.push(notice),
    notifySlack: async () => true,
    notifyApp: () => undefined,
    audit: () => undefined,
    defaultTz: 'UTC',
    graceMs: 10 * 60_000,
    alertCooldownMs: 300_000,
    sleep: async () => undefined,
    now: () => clock.now,
  });
  return { svc, notices, calls, requests, clock };
}

describe('WorkflowService', () => {
  it('a write step waits for approval, then the yes continues the run', async () => {
    writeWorkflow({ name: 'restart', steps: [{ run: 'tool:ssl_check' }, { run: 'tool:k8s_restart', with: { deployment: 'api' } }] });
    const s = service();
    const started = s.svc.start(s.svc.load().files[0]?.validation.workflow as Workflow, 'manual', 42);
    const paused = await started.settled;
    assert.equal(paused.status, 'waiting');
    const approval = s.notices.find((n) => n.approval !== undefined)?.approval;
    assert.ok(approval);
    if (approval === undefined) return;
    assert.equal(s.svc.approvals.claim(approval.approvalId, 7).ok, false, "not someone else's");
    const claim = s.svc.approvals.claim(approval.approvalId, 42);
    assert.ok(claim.ok);
    if (!claim.ok) return;
    assert.equal(s.svc.resume(claim.approval).status, 'tool_result');
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const record = s.svc.runs().find((r) => r.runId === started.runId);
    assert.equal(record?.status, 'ok');
    assert.deepEqual(s.calls.map((c) => c.tool), ['ssl_check', 'k8s_restart']);
  });

  it('an unanswered approval expires and the run is marked expired', async () => {
    writeWorkflow({ name: 'restart', steps: [{ run: 'tool:k8s_restart', with: { deployment: 'api' } }] });
    const s = service();
    const started = s.svc.start(s.svc.load().files[0]?.validation.workflow as Workflow, 'manual');
    assert.equal((await started.settled).status, 'waiting');
    s.clock.now += 299_000;
    assert.equal(s.svc.sweep(), 0);
    s.clock.now += 2_000;
    assert.equal(s.svc.sweep(), 1);
    const record = s.svc.runs().find((r) => r.runId === started.runId);
    assert.equal(record?.status, 'expired');
    assert.equal(record?.steps[0]?.status, 'expired');
    assert.equal(s.calls.length, 0, 'the write never ran');
  });

  it("a request step waits on the daemon's approval and resumes when it settles", async () => {
    writeWorkflow({ name: 'report', steps: [{ run: 'request', with: { text: 'run the nightly report' } }, { if: 'steps.0.output contains "done"', run: 'notify.slack', with: { text: 'report done' } }] });
    const pending: CommandResult = { status: 'approval_required', approvalId: 'ext-1', command: 'npm run report', description: 'report', isDestructive: false, expiresAt: Date.parse('2026-06-01T07:05:00Z'), reasons: [] };
    const s = service(() => pending);
    const started = s.svc.start(s.svc.load().files[0]?.validation.workflow as Workflow, 'cron 0 2 * * *');
    assert.equal((await started.settled).status, 'waiting');
    assert.equal(s.requests[0]?.owner, 'workflow:report', 'a triggered run asks as the workflow');
    assert.ok(s.svc.settled('ext-1', 'approved', { status: 'completed', command: 'npm run report', description: 'r', attempts: 1, exitCode: 0, output: 'report done', patches: [] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const record = s.svc.runs().find((r) => r.runId === started.runId);
    assert.equal(record?.status, 'ok');
    assert.deepEqual(record?.steps.map((r) => r.status), ['ok', 'ok']);
  });

  it('refuses a request the daemon marks destructive', async () => {
    writeWorkflow({ name: 'report', steps: [{ run: 'request', with: { text: 'tidy the server' } }] });
    const s = service(() => ({ status: 'approval_required', approvalId: 'ext-2', command: 'rm -rf /srv/tmp', description: 'x', isDestructive: true, expiresAt: Date.now() + 1000, reasons: [] }));
    const run = await s.svc.start(s.svc.load().files[0]?.validation.workflow as Workflow, 'manual').settled;
    assert.equal(run.status, 'refused');
    assert.ok(s.notices.every((n) => n.approval === undefined));
  });

  it('saving refuses an invalid workflow; history keeps the last 50; restart expires waiting runs', async () => {
    const refused = saveWorkflow(workspace, 'bad', JSON.stringify({ name: 'bad', steps: [{ run: 'tool:db_drop_table' }] }), context());
    assert.equal(refused.ok, false);
    assert.equal(fs.existsSync(path.join(workflowsDir(workspace), 'bad.json')), false);
    writeRunbookFile();
    writeWorkflow({ name: 'quick', steps: [{ run: 'runbook:backup-verify' }] });
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(workflowsDir(workspace), 'quick.json')).mode & 0o777, 0o600);
    const s = service();
    const workflow = s.svc.load().files[0]?.validation.workflow as Workflow;
    for (let i = 0; i < WORKFLOW_LIMITS.runs + 5; i += 1) await s.svc.start(workflow, 'manual').settled;
    assert.equal(s.svc.runs().length, WORKFLOW_LIMITS.runs);
    assert.ok(s.svc.runs().every((r) => r.status === 'ok'));

    writeWorkflow({ name: 'restart', steps: [{ run: 'tool:k8s_restart' }] });
    const waiting = await s.svc.start(s.svc.load().files.find((f) => f.name === 'restart')?.validation.workflow as Workflow, 'manual').settled;
    assert.equal(waiting.status, 'waiting');
    service().svc.init();
    assert.equal(readRuns(path.join(workspace, '.vigyl')).runs.find((r) => r.runId === waiting.runId)?.status, 'expired');
  });

  it('a webhook may start only the workflow it triggers; cron and alert triggers start runs', async () => {
    writeWorkflow({ name: 'hooked', trigger: { webhook: 'abcd1234' }, steps: [{ run: 'tool:ssl_check' }] });
    writeWorkflow({ name: 'nightly', trigger: { cron: '0 8 * * *' }, steps: [{ run: 'tool:ssl_check' }] });
    writeWorkflow({ name: 'on-disk', trigger: { alert: { source: 'health', pattern: 'disk' } }, steps: [{ run: 'tool:ssl_check' }] });
    const s = service();
    assert.equal((await s.svc.handle({ action: 'run', name: 'nightly', dryRun: false }, { owner: 'webhook:abcd1234' })).status, 'rejected');
    assert.equal((await s.svc.handle({ action: 'run', name: 'hooked', dryRun: false }, { owner: 'webhook:zzzz9999' })).status, 'rejected');
    assert.equal((await s.svc.handle({ action: 'run', name: 'hooked', dryRun: false }, { owner: 'webhook:abcd1234' })).status, 'tool_result');
    const dry = await s.svc.handle({ action: 'run', name: 'nightly', dryRun: true }, {});
    assert.ok(dry.status === 'tool_result' && dry.text.includes('nothing is run'));

    s.clock.now = Date.parse('2026-06-01T07:00:00Z');
    assert.equal(await s.svc.tick(), 0, 'first sight starts the clock, no backlog');
    s.clock.now = Date.parse('2026-06-01T08:00:30Z');
    assert.equal(await s.svc.tick(), 1);
    assert.equal(await s.svc.tick(), 0);

    assert.equal(s.svc.onAlert({ source: 'health', title: 'Disk 91%', text: 'disk is filling' }), 1);
    assert.equal(s.svc.onAlert({ source: 'health', title: 'Disk 92%', text: 'disk' }), 0, 'cooldown');
    assert.equal(s.svc.onAlert({ source: 'health', title: 'Workflow on-disk: notice', text: 'disk' }), 0, 'its own notices never trigger');
  });
});
