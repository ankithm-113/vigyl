import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AuditLog } from './audit-log';
import { correlateChanges, extractChanges, fencedJson, parseTime, rankChanges, scoreChange } from './change-correlator';
import { fenced, makeHub, NL, STANDARD_TOOLS } from './investigate.helper.test';

const SPIKE = Date.parse('2026-12-24T12:00:00Z');
const min = (n: number): string => new Date(SPIKE - n * 60_000).toISOString();

describe('ranking', () => {
  it('puts a larger blast radius first at the same distance', () => {
    const ranked = rankChanges(
      [
        { kind: 'commit', at: SPIKE - 5 * 60_000, title: 'c', source: { tool: 'recent_commits', id: 'abc1234' }, blastRadius: 1 },
        { kind: 'deploy', at: SPIKE - 5 * 60_000, title: 'd', source: { tool: 'vercel_deployments', id: 'dpl_1' }, blastRadius: 3 },
      ],
      SPIKE,
      30 * 60_000,
    );
    assert.deepEqual(ranked.map((r) => r.kind), ['deploy', 'commit']);
    assert.equal(ranked[0]?.minutesBefore, 5);
  });

  it('puts a much closer change first even with a smaller blast radius', () => {
    const ranked = rankChanges(
      [
        { kind: 'deploy', at: SPIKE - 29 * 60_000, title: 'd', source: { tool: 'vercel_deployments', id: 'dpl_1' }, blastRadius: 3 },
        { kind: 'commit', at: SPIKE - 60_000, title: 'c', source: { tool: 'recent_commits', id: 'abc1234' }, blastRadius: 1 },
      ],
      SPIKE,
      30 * 60_000,
    );
    assert.deepEqual(ranked.map((r) => r.kind), ['commit', 'deploy']);
    assert.ok(scoreChange(SPIKE, 3, SPIKE, 1) === 1);
  });

  it('parses ISO, epoch and Helm times', () => {
    assert.equal(parseTime('2026-12-24T11:55:00Z'), SPIKE - 5 * 60_000);
    assert.equal(parseTime(1_798_113_300), 1_798_113_300_000);
    assert.equal(parseTime('2026-12-24 11:55:00.123456 +0000 UTC'), SPIKE - 5 * 60_000 + 123);
    assert.equal(parseTime('not a time'), undefined);
  });

  it('finds timed objects anywhere in a fenced result', () => {
    const result = fenced('argocd deployment history', { name: 'web', deployments: [{ id: 7, deployedAt: min(3), targetRevision: 'v2' }] });
    const text = result.content[0]?.text ?? '';
    const items = extractChanges(fencedJson(text));
    assert.deepEqual(items, [{ at: SPIKE - 3 * 60_000, id: '7', title: 'v2' }]);
  });
});

describe('correlateChanges', () => {
  it('gathers deploys and commits in the window, cites each source, and drops the rest', async () => {
    const fake = await makeHub([
      ...STANDARD_TOOLS,
      {
        name: 'vercel_deployments',
        readOnly: true,
        answer: () =>
          fenced('vercel deployments', [
            { id: 'dpl_new', state: 'READY', commit: 'raise pool size', createdAt: min(4) },
            { id: 'dpl_old', state: 'READY', commit: 'old', createdAt: min(90) },
            { id: 'dpl_after', state: 'READY', commit: 'after', createdAt: new Date(SPIKE + 60_000).toISOString() },
          ]),
      },
      {
        name: 'recent_commits',
        readOnly: true,
        answer: () =>
          fenced('github commits', {
            commits: [{ sha: 'abc1234', message: 'tweak retry' + NL + 'body', date: min(10) }],
          }),
      },
    ]);
    const result = await correlateChanges(SPIKE, 30, {
      hub: fake.readOnly,
      sources: [{ tool: 'vercel_deployments', args: { projectId: 'prj_x' } }, { tool: 'recent_commits', kind: 'commit' }],
    });
    assert.deepEqual(
      result.changes.map((c) => [c.kind, c.source.tool, c.source.id, c.title]),
      [
        ['deploy', 'vercel_deployments', 'dpl_new', 'raise pool size'],
        ['commit', 'recent_commits', 'abc1234', 'tweak retry body'],
      ],
    );
    assert.deepEqual(fake.calls[0], { name: 'vercel_deployments', args: { projectId: 'prj_x' } });
    assert.deepEqual(result.window, { from: SPIKE - 30 * 60_000, to: SPIKE });
  });

  it('skips missing, failing, slow and refused sources instead of failing', async () => {
    const fake = await makeHub([
      ...STANDARD_TOOLS,
      { name: 'railway_deployments', readOnly: true, answer: () => ({ content: [{ type: 'text', text: 'Unauthorized' }], isError: true }) },
      { name: 'helm_history', readOnly: true, answer: () => Promise.reject(new Error('helm not installed')) },
      { name: 'argocd_app_history', readOnly: true, answer: () => new Promise(() => undefined) },
    ]);
    const result = await correlateChanges(SPIKE, 30, {
      hub: fake.readOnly,
      timeoutMs: 50,
      sources: [
        { tool: 'railway_deployments' },
        { tool: 'helm_history' },
        { tool: 'argocd_app_history' },
        { tool: 'not_connected_tool' },
        // A write tool configured as a source by mistake: refused, on record, never run.
        { tool: 'deploy_hotfix' },
      ],
    });
    assert.deepEqual(result.changes, []);
    const reasons = Object.fromEntries(result.skipped.map((s) => [s.source, s.reason]));
    assert.equal(reasons.railway_deployments, 'the tool returned an error');
    assert.equal(reasons.helm_history, 'helm not installed');
    assert.match(reasons.argocd_app_history ?? '', /no answer within 50 ms/);
    assert.equal(reasons.not_connected_tool, 'not configured');
    assert.match(reasons.deploy_hotfix ?? '', /^refused/);
    assert.equal(reasons.audit, 'no audit log');
    assert.ok(!fake.calls.some((c) => c.name === 'deploy_hotfix'));
    assert.deepEqual(fake.refusals.map((r) => r.subject), ['deploy_hotfix']);
  });

  it('skips everything cleanly with no hub and no audit log', async () => {
    const result = await correlateChanges(SPIKE);
    assert.deepEqual(result.changes, []);
    assert.deepEqual(result.skipped.map((s) => s.source), ['audit', 'recent_commits']);
  });

  it('reads config changes, approved deploys and scale actions from the audit log', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-m13inv-audit-'));
    try {
      let at = SPIKE - 20 * 60_000;
      const log = new AuditLog({ stateDir: dir, now: () => new Date(at) });
      log.append({ type: 'config_changed', actor: 'system', target: 'config', outcome: 'success', detail: { keys: ['monitor', 'hitl'] } });
      at = SPIKE - 8 * 60_000;
      log.append({ type: 'approval_granted', actor: '42', target: 'k8s_scale', outcome: 'success' });
      at = SPIKE - 2 * 60_000;
      log.append({ type: 'approval_granted', actor: '42', target: 'vercel_redeploy', outcome: 'success' });
      log.append({ type: 'approval_granted', actor: '42', target: 'create_issue', outcome: 'success' });
      log.append({ type: 'command_run', actor: '42', target: 'kubectl scale deploy/api --replicas=1', outcome: 'success' });
      log.append({ type: 'command_run', actor: '42', target: 'npm test', outcome: 'success' });
      at = SPIKE - 60 * 60_000;
      log.append({ type: 'config_changed', actor: 'system', target: 'config', outcome: 'success', detail: { keys: ['old'] } });
      const result = await correlateChanges(SPIKE, 30, { audit: log, sources: [] });
      assert.deepEqual(
        result.changes.map((c) => [c.kind, c.source.tool, c.source.id]),
        [
          ['deploy', 'audit', 'audit:3'],
          ['scale', 'audit', 'audit:5'],
          ['scale', 'audit', 'audit:2'],
          ['config', 'audit', 'audit:1'],
        ],
      );
      assert.equal(result.changes.find((c) => c.kind === 'config')?.title, 'config changed: monitor, hitl');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
