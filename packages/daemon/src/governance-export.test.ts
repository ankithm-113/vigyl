/**
 * `vigyl governance export` (part 3 feature 190): what the AI did, who
 * approved it, which model, what oversight existed, incidents and the
 * mapping; the hash chain verified, and a break refused loudly.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AuditLog, approvalRef } from './audit-log';
import { GovernanceChainError, OBLIGATION_MAPPING, buildApprovals, exportGovernance } from './governance-export';
import { TrailStore } from './reasoning-trail';

const NL = String.fromCharCode(10);
let workspace: string;
let stateDir: string;
const SECRET = 'export-secret-value-' + 'k'.repeat(10);
const FROM = new Date('2026-12-01T00:00:00.000Z');
const TO = new Date('2026-12-31T23:59:59.999Z');

function seed(): { trailRef: string } {
  let clock = Date.parse('2026-12-10T10:00:00.000Z');
  const log = new AuditLog({ stateDir, now: () => new Date((clock += 1000)) });
  const trailRef = new TrailStore({ stateDir }).save(
    {
      traceId: 'a'.repeat(32), kind: 'command', request: 'restart api', inputs: [], truncated: false, commands: [],
      model: [{ agent: 'supervisor', feature: 'parsed_command', provider: 'anthropic', model: 'claude-x', summary: { description: 'restart it' } }],
      tools: [],
    },
    { type: 'command_run', target: 'systemctl restart api' },
  );
  const ref = approvalRef('approval-1');
  log.append({ type: 'config_changed', actor: 'system', target: 'config', outcome: 'success', detail: { keys: ['hitl.require_for'] } });
  log.append({ type: 'approval_requested', actor: '42', target: 'systemctl restart api', outcome: 'pending', agent: 'agent:supervisor', detail: { approvalRef: ref } });
  log.append({ type: 'approval_granted', actor: 'slack:U123', target: 'systemctl restart api', outcome: 'success', agent: 'agent:supervisor', detail: { approvalRef: ref, approvers: [{ by: 'slack:U123' }] } });
  log.append({ type: 'command_run', actor: '42', target: 'systemctl restart api --key=' + SECRET, outcome: 'success', agent: 'agent:supervisor', detail: { status: 'completed', trailRef } });
  log.append({ type: 'governance_decision', actor: 'system', target: 'openai:gpt-x', outcome: 'denied', detail: { kind: 'model', rule: 'models' } });
  log.append({ type: 'incident_opened', actor: 'system', target: 'inc-1', outcome: 'success' });
  log.append({ type: 'device_added', actor: '42', target: 'phone', outcome: 'success' });
  return { trailRef };
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-govexp-'));
  stateDir = path.join(workspace, '.vigyl');
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('governance export', () => {
  it('writes the pack: actions, approvals, models, oversight, incidents, mapping, chain', () => {
    const { trailRef } = seed();
    const result = exportGovernance({
      workspaceRoot: workspace, from: FROM, to: TO, format: 'json', secrets: [SECRET],
      settings: { hitl: { require_for: ['delete'], timeout_seconds: 300 }, two_person: { enabled: true }, governance: { models: { enabled: true, allow: [{ model: 'anthropic:*', classes: ['internal'] }] } } },
      now: () => new Date('2027-01-01T00:00:00.000Z'),
    });
    assert.equal(result.broken, false);
    const pack = JSON.parse(fs.readFileSync(path.join(result.folder, 'governance-evidence.json'), 'utf8'));
    assert.equal(pack.chain.status, 'intact');
    assert.equal(pack.chain.wholeLog.ok, true);
    const types = pack.actions.map((row: { type: string }) => row.type);
    assert.deepEqual(types, ['command_run', 'governance_decision']);
    assert.equal(pack.actions[0].trailRef, trailRef);
    assert.equal(pack.actions[0].models, 'anthropic:claude-x');
    assert.equal(pack.actions[0].agent, 'agent:supervisor');
    assert.equal(pack.approvals.length, 1);
    assert.equal(pack.approvals[0].approver, 'slack:U123');
    assert.equal(pack.approvals[0].channel, 'slack');
    assert.equal(pack.approvals[0].requestedBy, '42');
    assert.equal(pack.approvals[0].decision, 'granted');
    assert.ok(pack.approvals[0].decidedAt > pack.approvals[0].requestedAt);
    assert.deepEqual(pack.models.map((row: { provider: string; model: string }) => row.provider + ':' + row.model), ['anthropic:claude-x']);
    assert.deepEqual(pack.oversight.approvals.require_for, ['delete']);
    assert.equal(pack.oversight.twoPerson.enabled, true);
    assert.equal(pack.oversight.governance.models.enabled, true);
    assert.deepEqual(pack.oversight.configChanged[0].keys, ['hitl.require_for']);
    assert.deepEqual(pack.incidents.map((row: { type: string }) => row.type), ['governance_decision', 'incident_opened']);
    assert.equal(pack.mapping.length, OBLIGATION_MAPPING.length);
    assert.ok(pack.mapping.some((row: { reference: string; verified: boolean }) => row.reference === 'Art. 26(6)' && row.verified));
    assert.ok(pack.mapping.some((row: { framework: string; verified: boolean }) => row.framework.startsWith('ISO') && !row.verified));
    const all = fs.readdirSync(result.folder).map((file) => fs.readFileSync(path.join(result.folder, file), 'utf8')).join(NL);
    assert.equal(all.includes(SECRET), false, 'secrets are scrubbed');
    assert.ok(fs.readFileSync(path.join(result.folder, 'README.md'), 'utf8').includes('Records, not compliance'));
    assert.ok(fs.readFileSync(path.join(result.folder, 'trails.jsonl'), 'utf8').includes(trailRef));
    // The export is itself audited, and the chain still verifies.
    const log = new AuditLog({ stateDir });
    assert.equal(log.list({ type: 'compliance_export' }).length, 1);
    assert.equal(log.verify().ok, true);
  });

  it('csv writes one file per part, with formula cells neutralised; zip writes both and a .zip', () => {
    seed();
    new AuditLog({ stateDir }).append({ type: 'command_run', actor: '42', target: '=HYPERLINK(1)', outcome: 'success' });
    const csv = exportGovernance({ workspaceRoot: workspace, from: FROM, to: new Date('2099-01-01T00:00:00.000Z'), format: 'csv' });
    const files = fs.readdirSync(csv.folder).sort();
    assert.deepEqual(files, ['README.md', 'actions.csv', 'approvals.csv', 'chain.json', 'incidents.csv', 'manifest.json', 'mapping.csv', 'models.csv', 'oversight.json']);
    const actions = fs.readFileSync(path.join(csv.folder, 'actions.csv'), 'utf8');
    assert.ok(actions.startsWith('seq,at,type,actor,agent,target,outcome,approvalRef,trailRef,models'));
    assert.ok(actions.includes("'=HYPERLINK(1)"));
    assert.equal(csv.zip, undefined);
    const zip = exportGovernance({ workspaceRoot: workspace, from: FROM, to: new Date('2099-01-01T00:00:00.000Z'), format: 'zip', outDir: path.join(workspace, 'out') });
    assert.ok(zip.zip !== undefined && fs.existsSync(zip.zip));
    assert.ok(fs.existsSync(path.join(zip.folder, 'governance-evidence.json')));
    assert.ok(fs.existsSync(path.join(zip.folder, 'actions.csv')));
    assert.equal(fs.readFileSync(zip.zip).readUInt32LE(0), 0x04034b50);
  });

  it('fails loudly on a broken chain and writes nothing', () => {
    seed();
    const log = new AuditLog({ stateDir });
    const file = path.join(log.dir, log.files()[0] as string);
    const lines = fs.readFileSync(file, 'utf8').split(NL);
    lines[2] = (lines[2] as string).replace('slack:U123', 'slack:U999');
    fs.writeFileSync(file, lines.join(NL));
    assert.throws(() => exportGovernance({ workspaceRoot: workspace, from: FROM, to: TO, format: 'json' }), (err: unknown) => {
      assert.ok(err instanceof GovernanceChainError);
      assert.match(err.message, new RegExp('BROKEN at entry 3'));
      return true;
    });
    assert.equal(fs.existsSync(path.join(stateDir, 'governance')), false);
  });

  it('with allowBrokenChain writes a pack marked BROKEN', () => {
    seed();
    const log = new AuditLog({ stateDir });
    const file = path.join(log.dir, log.files()[0] as string);
    const lines = fs.readFileSync(file, 'utf8').split(NL);
    lines.splice(1, 1);
    fs.writeFileSync(file, lines.join(NL));
    const result = exportGovernance({ workspaceRoot: workspace, from: FROM, to: TO, format: 'json', allowBrokenChain: true });
    assert.equal(result.broken, true);
    assert.ok(fs.readFileSync(path.join(result.folder, 'README.md'), 'utf8').startsWith('# BROKEN AUDIT CHAIN'));
    const pack = JSON.parse(fs.readFileSync(path.join(result.folder, 'governance-evidence.json'), 'utf8'));
    assert.equal(pack.chain.status, 'BROKEN');
  });

  it('pairs a denial and keeps an unanswered request pending', () => {
    const ref = approvalRef('x');
    const rows = buildApprovals([
      { seq: 1, at: 't1', type: 'approval_requested', actor: '7', target: 'rm', outcome: 'pending', detail: { approvalRef: ref }, prev: '', hash: '' },
      { seq: 2, at: 't2', type: 'approval_denied', actor: 'dashboard:me', target: 'x', outcome: 'denied', detail: { approvalRef: ref }, prev: '', hash: '' },
      { seq: 3, at: 't3', type: 'approval_requested', actor: '7', target: 'drop', outcome: 'pending', detail: { approvalRef: approvalRef('y') }, prev: '', hash: '' },
    ]);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.decision, 'denied');
    assert.equal(rows[0]?.channel, 'dashboard');
    assert.equal(rows[0]?.target, 'rm');
    assert.equal(rows[1]?.decision, 'pending');
  });

  it('refuses a bad range or format', () => {
    assert.throws(() => exportGovernance({ workspaceRoot: workspace, from: TO, to: FROM }), new RegExp('--from'));
    assert.throws(() => exportGovernance({ workspaceRoot: workspace, from: FROM, to: TO, format: 'xml' as 'json' }), new RegExp('--format'));
  });
});
