import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { z } from 'zod/v4';
import { configureObservability, observeCommand, observeDenial, observedProvider, resetObservedApprovals, runObserved } from './agent-observe';
import type { ExecutionResult } from './executor';
import type { LlmProvider } from './llm';
import { addRedactedValue } from './logger';
import { TraceStore, cleanTail, cleanText, formatTrace, newTraceRecord } from './traces';
import { newTraceId } from './telemetry';

let dir: string;
let store: TraceStore;

const SECRET = 'runtime-value-for-the-trace-test';

function provider(answer: unknown): LlmProvider {
  return {
    name: 'anthropic',
    model: 'claude-haiku-4-5',
    async structured(req) {
      return { parsed: req.schema.parse(answer), stopReason: 'end_turn', totalTokens: 42 };
    },
  };
}

function ran(command: string, exitCode: number, output: string): () => Promise<ExecutionResult> {
  return async () => ({ command, cwd: dir, exitCode, output, cleanOutput: output, durationMs: 2, timedOut: false, truncated: false });
}

const schema = z.object({ command: z.string(), description: z.string() });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-traces-'));
  store = new TraceStore({ stateDir: dir });
  configureObservability({ traces: store });
  addRedactedValue(SECRET);
  resetObservedApprovals();
});

afterEach(() => {
  configureObservability(undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('trace records', () => {
  it('keeps what it saw, what the model returned, what ran and the outcome, linked by the trace id on the result', async () => {
    const llm = observedProvider(provider({ command: 'df -h', description: 'Show disk use' }), 'supervisor');
    const result = await runObserved({ kind: 'command', request: 'how full is the disk?', owner: '7' }, async () => {
      await llm.structured({ schemaName: 'parsed_command', schema, system: 'system', user: 'Developer request: how full is the disk?', maxTokens: 50, timeoutMs: 1000, what: 'parse' });
      await observeCommand('df -h', ran('df -h', 0, 'Filesystem Size Used Avail Use% Mounted on' + String.fromCharCode(10) + '/dev/sda1 50G 20G 30G 40% /'));
      return { status: 'completed', description: 'Show disk use', message: 'The disk is at 40%.' };
    });
    const id = (result as unknown as { traceId?: string }).traceId!;
    assert.equal(id.length, 32);
    const record = store.load(id)!;
    assert.equal(record.request, 'how full is the disk?');
    assert.equal(record.saw[0]!.source, 'parsed_command');
    assert.deepEqual(record.model[0]!.parsed, { command: 'df -h', description: 'Show disk use' });
    assert.equal(record.model[0]!.tokens, 42);
    assert.equal(record.commands[0]!.command, 'df -h');
    assert.equal(record.commands[0]!.status, 'completed');
    assert.equal(record.outcome!.status, 'completed');
    assert.equal(record.claims[0]!.verdict, 'verified', 'the claim was checked against df');
    assert.equal((result as unknown as { claims?: unknown[] }).claims?.length, 1);
    assert.ok(formatTrace(record).includes('What the model returned'));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(store.dir, id + '.json')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(store.dir).mode & 0o777, 0o700);
    }
  });

  it('never stores secrets: the request, model input, parsed fields and output are scrubbed and masked', async () => {
    const llm = observedProvider(provider({ command: 'echo ' + SECRET, description: 'mail ops@example.com' }), 'supervisor');
    const result = await runObserved({ kind: 'command', request: 'use ' + SECRET + ' for ops@example.com' }, async () => {
      await llm.structured({ schemaName: 'parsed_command', schema, system: 's', user: 'token ' + SECRET, maxTokens: 50, timeoutMs: 1000, what: 'parse' });
      await observeCommand('echo ' + SECRET, ran('echo', 0, 'printed ' + SECRET + ' to card 4111 1111 1111 1111'));
      return { status: 'completed', description: 'done' };
    });
    const text = fs.readFileSync(path.join(store.dir, (result as unknown as { traceId: string }).traceId + '.json'), 'utf8');
    assert.ok(!text.includes(SECRET));
    assert.ok(!text.includes('ops@example.com'));
    assert.ok(!text.includes('4111 1111 1111 1111'));
  });

  it('caps what it keeps', () => {
    const long = 'x'.repeat(20_000);
    assert.ok(cleanText(long).length < 4100);
    const tail = cleanTail('start' + long + 'the end');
    assert.ok(tail.endsWith('the end'));
    assert.ok(tail.length < 4100);
  });

  it('an approval continues the same trace, with the wait; a denial is recorded', async () => {
    const asked = await runObserved({ kind: 'command', request: 'restart api' }, async () => ({ status: 'approval_required', approvalId: 'appr-1', reasons: ['it restarts a service'] }));
    const id = (asked as unknown as { traceId: string }).traceId;
    const approved = await runObserved({ kind: 'approval', request: 'approval', approvalId: 'appr-1', decision: 'approved' }, async () => {
      await observeCommand('systemctl restart api', ran('systemctl restart api', 0, 'ok'));
      return { status: 'completed', description: 'Restarted' };
    });
    assert.equal((approved as unknown as { traceId: string }).traceId, id);
    const record = store.load(id)!;
    assert.deepEqual(record.approvals.map((a) => a.event), ['requested', 'approved']);
    assert.equal(typeof record.approvals[1]!.waitMs, 'number');
    assert.equal(typeof record.commands[0]!.approvalWaitMs, 'number');
    assert.ok(!fs.readFileSync(path.join(store.dir, id + '.json'), 'utf8').includes('appr-1'), 'only a one-way ref to the approval is kept');

    // An approve() the store refuses (another owner) is recorded as refused and leaves the request waiting.
    const waiting = await runObserved({ kind: 'command', request: 'deploy' }, async () => ({ status: 'approval_required', approvalId: 'appr-3', reasons: [] }));
    await runObserved({ kind: 'approval', request: 'approval', approvalId: 'appr-3', decision: 'approved' }, async () => ({ status: 'rejected', reason: 'not yours' }));
    const real = await runObserved({ kind: 'approval', request: 'approval', approvalId: 'appr-3', decision: 'approved' }, async () => ({ status: 'completed', description: 'Deployed' }));
    assert.equal((real as unknown as { traceId: string }).traceId, (waiting as unknown as { traceId: string }).traceId);
    assert.deepEqual(store.load((waiting as unknown as { traceId: string }).traceId)!.approvals.map((a) => a.event), ['requested', 'refused', 'approved']);

    const second = await runObserved({ kind: 'command', request: 'drop table' }, async () => ({ status: 'approval_required', approvalId: 'appr-2', reasons: [] }));
    observeDenial('appr-2', true);
    const denied = store.load((second as unknown as { traceId: string }).traceId)!;
    assert.equal(denied.outcome!.status, 'denied');
    assert.equal(denied.approvals.at(-1)!.event, 'denied');
  });

  it('is off when traces.enabled is false, and the result is then unchanged', async () => {
    configureObservability({ traces: new TraceStore({ stateDir: dir, settings: { enabled: false, retention_days: 30, max_mb: 50 } }) });
    const result = await runObserved({ kind: 'command', request: 'x' }, async () => ({ status: 'completed' }));
    assert.deepEqual(result, { status: 'completed' });
    assert.equal(fs.existsSync(path.join(dir, 'traces')), false);
  });

  it('refuses ids that are not trace ids, and prunes by age', () => {
    assert.equal(store.load('../../etc/passwd'), undefined);
    const old = newTraceRecord(newTraceId(), 'command', 'old', new Date());
    store.save(old);
    const file = path.join(store.dir, old.id + '.json');
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    fs.utimesSync(file, longAgo, longAgo);
    const fresh = newTraceRecord(newTraceId(), 'command', 'fresh', new Date());
    store.save(fresh);
    assert.equal(store.prune(), 1);
    assert.equal(store.load(old.id), undefined);
    assert.ok(store.load(fresh.id) !== undefined);
    assert.deepEqual(store.list().map((entry) => entry.id), [fresh.id]);
  });
});
