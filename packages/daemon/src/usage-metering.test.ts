import * as assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AuditLog, type AuditEntry } from './audit-log';
import { formatUsageReport, meterUsage, signUsageReport, usageSigningInput, workspaceRef } from './usage-metering';

let dir: string;
const NOW = new Date('2026-12-25T12:00:00.000Z');

function entry(type: string, at: string, extra: Partial<AuditEntry> = {}): AuditEntry {
  return { seq: 1, at, type, actor: '42', target: 't', outcome: 'success', detail: {}, prev: '0', hash: '0', ...extra } as AuditEntry;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-usage-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('usage metering', () => {
  it('counts actions and tasks for the period only, per agent', () => {
    const entries = [
      entry('command_run', '2026-12-01T00:00:00.000Z', { agent: 'agent:executor' }),
      entry('command_run', '2026-12-02T00:00:00.000Z', { agent: 'agent:executor' }),
      entry('command_run', '2026-11-30T23:59:59.000Z'),
      entry('mcp_gateway_call', '2026-12-03T00:00:00.000Z'),
      entry('approval_granted', '2026-12-03T00:00:00.000Z'),
      entry('approval_granted', '2026-12-03T00:00:00.000Z', { outcome: 'denied' }),
      entry('purchase', '2026-12-04T00:00:00.000Z', { detail: { step: 'paid' } }),
      entry('purchase', '2026-12-04T00:00:00.000Z', { detail: { step: 'requested' } }),
      entry('workflow_run', '2026-12-05T00:00:00.000Z', { outcome: 'pending' }),
      entry('workflow_run', '2026-12-05T00:01:00.000Z'),
      entry('runbook_step', '2026-12-06T00:00:00.000Z', { agent: 'agent:runbook' }),
      entry('schedule', '2026-12-06T00:00:00.000Z', { detail: { event: 'schedule_run' } }),
      entry('schedule', '2026-12-06T00:00:00.000Z', { detail: { event: 'schedule_added' } }),
      entry('a2a_task', '2026-12-07T00:00:00.000Z'),
      entry('delegation', '2026-12-08T00:00:00.000Z', { target: 'dl_1' }),
      entry('delegation', '2026-12-08T01:00:00.000Z', { target: 'dl_1' }),
      entry('delegation', '2026-12-08T02:00:00.000Z', { target: 'dl_2' }),
      entry('config_changed', '2026-12-09T00:00:00.000Z'),
    ];
    const report = meterUsage({ stateDir: dir, workspaceRoot: dir, entries, now: () => NOW });
    assert.equal(report.period, '2026-12');
    assert.deepEqual(report.actions, { commands: 2, tool_calls: 1, approvals_granted: 1, purchases_paid: 1, total: 5 });
    assert.deepEqual(report.tasks, { workflow_runs: 1, runbook_steps: 1, schedule_runs: 1, a2a_tasks: 1, delegations: 2, total: 6 });
    assert.deepEqual(report.by_agent['agent:executor'], { actions: 2, tasks: 0 });
    assert.deepEqual(report.by_agent['agent:runbook'], { actions: 0, tasks: 1 });
    assert.equal(report.workspace, workspaceRef(dir));
    assert.equal(report.model, null);
  });

  it('reads model calls, tokens and agent time from the usage ledger of the same month', () => {
    fs.writeFileSync(path.join(dir, 'llm-usage.json'), JSON.stringify({
      month: '2026-12',
      cells: {
        a: { agent: 'supervisor', calls: 2, errors: 1, tokens: 300, latencies: [100, 300] },
        b: { agent: 'analyzer', calls: 4, errors: 0, tokens: 50, latencies: [10, 30] },
      },
    }));
    const report = meterUsage({ stateDir: dir, workspaceRoot: dir, entries: [], now: () => NOW });
    assert.deepEqual(report.model, { calls: 6, errors: 1, tokens: 350 });
    // 400 exact, plus 4 calls at the 20 ms average.
    assert.deepEqual(report.agent_time, { ms: 480, approximate: true });
    const old = meterUsage({ stateDir: dir, workspaceRoot: dir, entries: [], period: '2026-11', now: () => NOW });
    assert.equal(old.model, null);
    assert.match(old.notes.join(' '), /current month only/);
  });

  it('reads the real audit log when no entries are given', () => {
    const log = new AuditLog({ stateDir: dir, now: () => NOW });
    log.append({ type: 'command_run', actor: '42', target: 'ls', outcome: 'success' });
    const report = meterUsage({ stateDir: dir, workspaceRoot: dir, now: () => NOW });
    assert.equal(report.actions.commands, 1);
    assert.match(formatUsageReport(report), /Actions: 1/);
  });

  it('signs the canonical report with the licence key, and any change breaks it', () => {
    const report = meterUsage({ stateDir: dir, workspaceRoot: dir, entries: [], now: () => NOW });
    const key = 'vgl_' + 'k'.repeat(43);
    const signed = signUsageReport(report, key);
    assert.equal(JSON.stringify(signed).includes(key), false, 'the key itself is never in the report');
    const expected = createHmac('sha256', key).update(usageSigningInput(signed.report)).digest('base64url');
    assert.equal(signed.signature.value, expected);
    const tampered = { ...signed.report, actions: { ...signed.report.actions, total: 0, commands: 0 } };
    tampered.actions.total = 99;
    assert.notEqual(createHmac('sha256', key).update(usageSigningInput(tampered)).digest('base64url'), signed.signature.value);
    assert.throws(() => signUsageReport(report, ''));
  });

  it('refuses a period that is not a month', () => {
    assert.throws(() => meterUsage({ stateDir: dir, workspaceRoot: dir, entries: [], period: '2026-13' }));
  });
});
