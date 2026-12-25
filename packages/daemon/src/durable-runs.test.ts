import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { RunStore, parseRunsCommand, planResume, type DurableStep } from './durable-runs';
import { RunbookService } from './runbook-service';
import { SecurityLayer } from './security';
import type { Runbook } from './runbooks';
import { runWorkflow, type Workflow, type WorkflowRunDeps } from './workflows';
import { journalFor } from './durable-runs';

let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-durable-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const step = (index: number, risk: DurableStep['risk'], state: DurableStep['state']): DurableStep => ({ index, name: 'step ' + index, risk, state });

describe('planResume', () => {
  it('skips finished steps and re-runs an unfinished read step', () => {
    const plan = planResume({ steps: [step(0, 'read', 'done'), step(1, 'read', 'running'), step(2, 'write', 'pending')] });
    assert.equal(plan.startAt, 1);
    assert.deepEqual(plan.steps.map((entry) => entry.decision), ['skip', 'rerun', 'ask']);
    assert.equal(plan.needsPerson, false);
  });

  it('asks again for a write that was approved but not confirmed finished', () => {
    for (const state of ['approved', 'running'] as const) {
      const plan = planResume({ steps: [step(0, 'read', 'done'), step(1, 'write', state), step(2, 'read', 'pending')] });
      assert.equal(plan.steps[1]?.decision, 'ask_again', state);
      assert.equal(plan.needsPerson, true);
      assert.match(plan.summary, /approved but not confirmed/);
    }
  });

  it('a destructive step always asks again, whatever its state', () => {
    for (const state of ['pending', 'approved', 'running', 'failed'] as const) {
      const plan = planResume({ steps: [step(0, 'destructive', state)] });
      assert.equal(plan.steps[0]?.decision, 'ask_again', state);
      assert.equal(plan.needsPerson, true);
    }
  });

  it('a write that finished is never run twice', () => {
    const plan = planResume({ steps: [step(0, 'write', 'done'), step(1, 'read', 'pending')] });
    assert.equal(plan.startAt, 1);
    assert.equal(plan.steps[0]?.decision, 'skip');
  });
});

describe('RunStore', () => {
  it('writes atomically, 0600 in a 0700 folder', { skip: process.platform === 'win32' }, () => {
    const store = new RunStore(path.join(workspace, '.vigyl'));
    const run = store.create({ kind: 'runbook', name: 'rb', owner: 42, steps: [{ name: 'a', risk: 'read' }], definition: { id: 'rb' } });
    const file = path.join(store.dir, run.id + '.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(store.dir).mode & 0o777, 0o700);
    assert.equal(fs.readdirSync(store.dir).filter((name) => name.endsWith('.tmp')).length, 0);
    assert.equal(store.get(run.id)?.owner, 42);
  });

  it('marks running and waiting runs interrupted on start', () => {
    const store = new RunStore(path.join(workspace, '.vigyl'));
    const a = store.create({ kind: 'runbook', name: 'a', steps: [{ name: 'x', risk: 'read' }], definition: {} });
    const b = store.create({ kind: 'workflow', name: 'b', steps: [{ name: 'y', risk: 'write' }], definition: {} });
    store.update(b.id, (run) => {
      run.status = 'waiting';
    });
    const c = store.create({ kind: 'heal', name: 'c', steps: [{ name: 'z', risk: 'write' }], definition: {} });
    store.update(c.id, (run) => {
      run.status = 'done';
    });
    const changed = store.markInterrupted().map((run) => run.id).sort();
    assert.deepEqual(changed, [a.id, b.id].sort());
    assert.equal(store.get(c.id)?.status, 'done');
  });

  it('refuses an id that is not a run id (no path traversal)', () => {
    const store = new RunStore(path.join(workspace, '.vigyl'));
    assert.equal(store.get('../../etc/passwd'), undefined);
    assert.equal(parseRunsCommand('/runs show ../x')?.action, 'usage');
    assert.deepEqual(parseRunsCommand('/runs resume run-0123456789ab'), { action: 'resume', id: 'run-0123456789ab' });
    assert.equal(parseRunsCommand('/run'), undefined);
  });
});

const RUNBOOK: Runbook = {
  id: 'restart-api',
  title: 'Restart the API',
  file: 'restart-api.md',
  triggers: [],
  steps: [
    { n: 1, text: 'Check the status', tag: 'read', action: { kind: 'shell', command: 'echo status' } },
    { n: 2, text: 'Restart it', tag: 'write', action: { kind: 'shell', command: 'echo restarting' } },
    { n: 3, text: 'Check again', tag: 'read', action: { kind: 'shell', command: 'echo status again' } },
  ],
} as unknown as Runbook;

function service(store: RunStore, ran: string[]): RunbookService {
  return new RunbookService({
    workspaceRoot: workspace,
    timeoutSeconds: 300,
    triggers: () => [],
    security: new SecurityLayer(workspace),
    findTool: () => undefined,
    callTool: async () => ({ isError: false, text: '' }),
    runShell: async (command) => {
      ran.push(command);
      return { exitCode: 0, output: 'ok' };
    },
    runStore: store,
  });
}

describe('durable runbooks', () => {
  it('journals each step: read done, write waiting for its approval', async () => {
    const store = new RunStore(path.join(workspace, '.vigyl'));
    const ran: string[] = [];
    const rb = service(store, ran);
    const internal = rb as unknown as { durableStart(r: Runbook, o: unknown): string | undefined; execute(...args: unknown[]): Promise<unknown> };
    const id = internal.durableStart(RUNBOOK, 7);
    assert.ok(id);
    const result = (await internal.execute(RUNBOOK, 7, [], () => undefined, {}, id)) as { status: string };
    assert.equal(result.status, 'approval_required');
    const run = store.get(id ?? '');
    assert.equal(run?.status, 'waiting');
    assert.deepEqual(run?.steps.map((entry) => entry.state), ['done', 'pending', 'pending']);
    assert.deepEqual(ran, ['echo status']);
  });

  it('after a crash mid-write, resuming asks again instead of running the write', async () => {
    const store = new RunStore(path.join(workspace, '.vigyl'));
    const run = store.create({ kind: 'runbook', name: RUNBOOK.id, owner: 7, steps: RUNBOOK.steps.map((s) => ({ name: s.text, risk: s.tag })), definition: RUNBOOK });
    // As the journal left it: step 1 done, step 2 approved and started, then the process died.
    store.step(run.id, 0, 'done', 'ok');
    store.step(run.id, 1, 'approved');
    store.update(run.id, (record) => {
      record.results = [{ n: 1, text: 'Check the status', tag: 'read', risk: 'read', status: 'ok', output: 'ok' }];
    });
    const interrupted = store.markInterrupted();
    assert.equal(interrupted.length, 1);
    const ran: string[] = [];
    const result = await service(store, ran).resumeDurable(store.get(run.id)!, 7, [], () => undefined);
    assert.equal(result.status, 'approval_required');
    assert.deepEqual(ran, [], 'neither the done read nor the unconfirmed write ran');
  });

  it('a read step that was cut off runs again by itself, then the write asks', async () => {
    const store = new RunStore(path.join(workspace, '.vigyl'));
    const run = store.create({ kind: 'runbook', name: RUNBOOK.id, owner: 7, steps: RUNBOOK.steps.map((s) => ({ name: s.text, risk: s.tag })), definition: RUNBOOK });
    store.step(run.id, 0, 'running');
    store.markInterrupted();
    const ran: string[] = [];
    const result = await service(store, ran).resumeDurable(store.get(run.id)!, 7, [], () => undefined);
    assert.deepEqual(ran, ['echo status']);
    assert.equal(result.status, 'approval_required');
  });

  it('a cancelled run is not continued by a late approval', async () => {
    const store = new RunStore(path.join(workspace, '.vigyl'));
    const ran: string[] = [];
    const rb = service(store, ran);
    const internal = rb as unknown as { durableStart(r: Runbook, o: unknown): string | undefined; execute(...args: unknown[]): Promise<{ status: string; approvalId?: string }> };
    const id = internal.durableStart(RUNBOOK, 7) ?? '';
    const pending = await internal.execute(RUNBOOK, 7, [], () => undefined, {}, id);
    store.update(id, (record) => {
      record.status = 'cancelled';
    });
    const claim = rb.approvals.claim(pending.approvalId ?? '', 7);
    assert.ok(claim.ok);
    const result = await rb.resume(claim.ok ? claim.approval : (undefined as never), 7, () => undefined);
    assert.equal(result.status, 'rejected');
    assert.deepEqual(ran, ['echo status']);
  });
});

describe('durable workflows', () => {
  it('journals skipped, done and waiting steps', async () => {
    const store = new RunStore(path.join(workspace, '.vigyl'));
    const workflow = {
      name: 'nightly',
      trigger: { kind: 'manual' },
      steps: [
        { index: 0, run: 'tool:status', action: { kind: 'tool', name: 'status', args: {} } },
        { index: 1, run: 'tool:restart', action: { kind: 'tool', name: 'restart', args: {} } },
      ],
    } as unknown as Workflow;
    const run = store.create({ kind: 'workflow', name: 'nightly', steps: [{ name: 'status', risk: 'read' }, { name: 'restart', risk: 'write' }], definition: workflow });
    const tools = new Map([
      ['status', { name: 'status', serverId: 's', description: '', inputSchema: {}, readOnly: true, destructive: false }],
      ['restart', { name: 'restart', serverId: 's', description: '', inputSchema: {}, readOnly: false, destructive: false }],
    ]);
    const deps = {
      findTool: (name: string) => tools.get(name),
      triggers: [],
      security: new SecurityLayer(workspace),
      loadRunbook: () => undefined,
      runShell: async () => ({ exitCode: 0, output: '' }),
      callTool: async () => ({ isError: false, text: 'fine' }),
      notifySlack: async () => true,
      notifyApp: () => undefined,
      requestApproval: async () => 'pending' as const,
      audit: () => undefined,
      actor: 'test',
      runId: 'r-1',
      sleep: async () => undefined,
      journal: journalFor(store, run.id),
    } as unknown as WorkflowRunDeps;
    const result = await runWorkflow(workflow, deps);
    assert.equal(result.status, 'waiting');
    const record = store.get(run.id);
    assert.equal(record?.status, 'waiting');
    assert.deepEqual(record?.steps.map((entry) => entry.state), ['done', 'pending']);
    assert.equal(planResume(record!).steps[1]?.decision, 'ask');
  });
});
