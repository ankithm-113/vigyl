import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  AutonomyStore,
  DESTRUCTIVE_ALWAYS_ASKS,
  WRITE_REASONS,
  autonomyAuditDetail,
  classifyToolAction,
  decideAutonomy,
  holdingReasons,
  parseAutonomyCommand,
  type AutonomyCheck,
  type AutonomyLevel,
} from './autonomy';
import { toolGate, type McpTool } from './mcp-guy';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-autonomy-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function tool(name: string, overrides: Partial<McpTool> = {}): McpTool {
  return { name, description: '', serverId: 'svc', inputSchema: {}, readOnly: false, destructive: false, ...overrides };
}

/** A check that WOULD run autonomously at L4: each test flips one thing. */
function check(overrides: Partial<AutonomyCheck> = {}): AutonomyCheck {
  return {
    service: 'web',
    actionType: 'restart_stateless',
    destructive: false,
    level: 4,
    reasons: ['the tool is not read-only'],
    twoPerson: false,
    stepUp: false,
    blocklisted: false,
    requesterIsPerson: true,
    unattended: false,
    minConfidence: 0.8,
    actOn: [],
    runsLastHour: 0,
    maxPerHour: 5,
    ...overrides,
  };
}

describe('decideAutonomy: the hard rules', () => {
  it('the baseline check is autonomous at L4 (so every test below changes one thing)', () => {
    assert.equal(decideAutonomy(check()).act, 'autonomous');
  });

  it('destructive ALWAYS asks, at L4 and at every level', () => {
    for (const level of [0, 1, 2, 3, 4] as AutonomyLevel[]) {
      const flagged = decideAutonomy(check({ level, destructive: true }));
      assert.deepEqual(flagged, { act: 'ask', why: DESTRUCTIVE_ALWAYS_ASKS });
      const typed = decideAutonomy(check({ level, actionType: 'destructive' }));
      assert.deepEqual(typed, { act: 'ask', why: DESTRUCTIVE_ALWAYS_ASKS });
    }
    // Even with nothing else holding it and the act_on list naming everything.
    assert.equal(decideAutonomy(check({ level: 4, destructive: true, reasons: [], actOn: ['write', 'deploy'] })).act, 'ask');
  });

  it('L0 and L1 ask for everything', () => {
    assert.equal(decideAutonomy(check({ level: 0 })).act, 'ask');
    assert.equal(decideAutonomy(check({ level: 1 })).act, 'ask');
  });

  it('a policy require_approval reason keeps the approval at L4', () => {
    const verdict = decideAutonomy(check({ reasons: ['the tool is not read-only', 'policy rule prod-restarts requires approval'] }));
    assert.equal(verdict.act, 'ask');
    assert.ok(verdict.act === 'ask' && verdict.why.includes('prod-restarts'));
  });

  it('a two-person rule keeps the approval at L4', () => {
    assert.deepEqual(decideAutonomy(check({ twoPerson: true })), { act: 'ask', why: 'a two-person rule matches it' });
  });

  it('step-up keeps the approval at L4', () => {
    assert.deepEqual(decideAutonomy(check({ stepUp: true })), { act: 'ask', why: 'it needs step-up' });
  });

  it('the blocklist keeps the approval at L4', () => {
    assert.deepEqual(decideAutonomy(check({ blocklisted: true })), { act: 'ask', why: 'the command blocklist matches its arguments' });
  });

  it('an injection reason keeps the approval at L4', () => {
    const verdict = decideAutonomy(check({ reasons: ['the tool is not read-only', 'suspicious content (possible prompt injection) was in what the model read'] }));
    assert.equal(verdict.act, 'ask');
  });

  it('low confidence keeps the approval at L4: a reason or a score', () => {
    assert.equal(decideAutonomy(check({ reasons: ['the tool is not read-only', 'low confidence (0.40)'] })).act, 'ask');
    assert.equal(decideAutonomy(check({ confidence: 0.5 })).act, 'ask');
    assert.equal(decideAutonomy(check({ confidence: Number.NaN })).act, 'ask');
    assert.equal(decideAutonomy(check({ confidence: 0.9 })).act, 'autonomous');
  });

  it('a guardrail, second-opinion, change-risk, budget or keyword reason keeps the approval', () => {
    for (const reason of ['guardrail: output filter flagged it', 'second opinion: concerns', 'high change risk (score 80/100)', 'error budget low', 'it mentions "production", which you asked to be warned about', 'it comes from the plugin "x"']) {
      assert.equal(decideAutonomy(check({ reasons: ['the tool is not read-only', reason] })).act, 'ask', reason);
    }
  });

  it('the hourly limit holds at L4', () => {
    assert.equal(decideAutonomy(check({ runsLastHour: 5 })).act, 'ask');
    assert.equal(decideAutonomy(check({ maxPerHour: 0 })).act, 'ask');
  });

  it('not a person, or unattended, asks', () => {
    assert.equal(decideAutonomy(check({ requesterIsPerson: false })).act, 'ask');
    assert.equal(decideAutonomy(check({ unattended: true })).act, 'ask');
  });

  it('L2 runs only the safe list; L3 adds the act_on list; L4 any non-destructive', () => {
    assert.equal(decideAutonomy(check({ level: 2, actionType: 'cache_clear' })).act, 'autonomous');
    assert.equal(decideAutonomy(check({ level: 2, actionType: 'restart' })).act, 'ask');
    assert.equal(decideAutonomy(check({ level: 2, actionType: 'deploy', actOn: ['deploy'] })).act, 'ask');
    assert.equal(decideAutonomy(check({ level: 3, actionType: 'deploy' })).act, 'ask');
    assert.equal(decideAutonomy(check({ level: 3, actionType: 'deploy', actOn: ['deploy'] })).act, 'autonomous');
    assert.equal(decideAutonomy(check({ level: 4, actionType: 'write' })).act, 'autonomous');
  });

  it('only the gate write reasons are waivable, and they match toolGate word for word', () => {
    const writer = toolGate(tool('svc_restart'), { serverId: 'svc', tool: 'svc_restart', args: {}, description: '' });
    assert.deepEqual(holdingReasons(writer.reasons), []);
    const always = toolGate(tool('rerun_failed_jobs'), { serverId: 'svc', tool: 'rerun_failed_jobs', args: {}, description: '' });
    assert.ok(always.reasons.includes(WRITE_REASONS[0] as string));
    assert.deepEqual(holdingReasons(always.reasons), []);
    const destructive = toolGate(tool('svc_x', { destructive: true }), { serverId: 'svc', tool: 'svc_x', args: {}, description: '' });
    assert.notDeepEqual(holdingReasons(destructive.reasons), []);
  });

  it('the audit detail says autonomous, the level and the rule', () => {
    const verdict = decideAutonomy(check({ level: 2 }));
    assert.equal(verdict.act, 'autonomous');
    if (verdict.act !== 'autonomous') return;
    const detail = autonomyAuditDetail(verdict, { service: 'web', actionType: 'restart_stateless', destructive: false });
    assert.equal(detail.autonomous, true);
    assert.equal(detail.level, 'L2');
    assert.match(String(detail.rule), new RegExp('L2 allows the safe action restart_stateless'));
  });
});

describe('classifyToolAction', () => {
  const none = (): boolean => false;
  it('destructive wins: by declaration or by name', () => {
    assert.equal(classifyToolAction(tool('svc_restart', { destructive: true }), { serverId: 'svc', tool: 'svc_restart', args: {}, description: '' }, none).actionType, 'destructive');
    for (const name of ['k8s_delete_pod', 'redis_flushdb', 'fastly_purge_all', 'svc_stop', 'helm_rollback', 'db_restore', 'docker_kill']) {
      assert.equal(classifyToolAction(tool(name, { readOnly: true }), { serverId: 'svc', tool: name, args: {}, description: '' }, none).actionType, 'destructive', name);
    }
  });

  it('restart is restart_stateless only for a service the operator marked stateless', () => {
    const call = { serverId: 'svc', tool: 'svc_restart', args: { service: 'web' }, description: '' };
    assert.equal(classifyToolAction(tool('svc_restart'), call, none).actionType, 'restart');
    assert.equal(classifyToolAction(tool('svc_restart'), call, (service) => service === 'web').actionType, 'restart_stateless');
    assert.equal(classifyToolAction(tool('svc_restart'), call, none).service, 'web');
  });

  it('a tool Vigyl always asks before is never a read, even when it says read-only', () => {
    const action = classifyToolAction(tool('rerun_failed_jobs', { readOnly: true }), { serverId: 'gh', tool: 'rerun_failed_jobs', args: {}, description: '' }, none);
    assert.equal(action.actionType, 'ci_retry');
  });

  it('a plugin read-only claim is not a read', () => {
    const action = classifyToolAction(tool('clear_cache', { readOnly: true, plugin: true }), { serverId: 'p', tool: 'clear_cache', args: {}, description: '' }, none);
    assert.equal(action.actionType, 'cache_clear');
  });
});

describe('AutonomyStore', () => {
  it('everything is L1 by default, destructive and read always L1', () => {
    const store = new AutonomyStore({ stateDir: dir });
    assert.equal(store.levelOf('web', 'restart_stateless'), 1);
    assert.equal(store.levelOf('web', 'destructive'), 1);
    assert.equal(store.levels().length, 0);
  });

  it('raising above L1 is only pending until an admin approves it', () => {
    const store = new AutonomyStore({ stateDir: dir });
    const asked = store.request({ service: 'web', action: 'cache_clear', level: 2, by: 'member' });
    assert.equal(asked.status, 'pending');
    assert.equal(store.levelOf('web', 'cache_clear'), 1);
    if (asked.status !== 'pending') return;
    assert.equal(store.approve(asked.change.id, { by: 'member', isAdmin: false, stepUp: 'not_required' }).status, 'refused');
    assert.equal(store.levelOf('web', 'cache_clear'), 1);
    assert.equal(store.approve(asked.change.id, { by: 'admin', isAdmin: true, stepUp: 'missing' }).status, 'refused');
    assert.equal(store.levelOf('web', 'cache_clear'), 1);
    const approved = store.approve(asked.change.id, { by: 'admin', isAdmin: true, stepUp: 'ok' });
    assert.equal(approved.status, 'applied');
    assert.equal(store.levelOf('web', 'cache_clear'), 2);
    assert.equal(approved.status === 'applied' && approved.entry.approved_by, 'admin');
    // Approving twice does nothing more.
    assert.equal(store.approve(asked.change.id, { by: 'admin', isAdmin: true, stepUp: 'ok' }).status, 'refused');
  });

  it('refuses any level above L1 for destructive actions, even through the file', () => {
    const store = new AutonomyStore({ stateDir: dir });
    assert.equal(store.request({ service: 'web', action: 'destructive', level: 4, by: 'admin' }).status, 'refused');
    fs.writeFileSync(path.join(dir, 'autonomy.json'), JSON.stringify({ version: 1, levels: [{ service: 'web', action: 'destructive', level: 4, set_by: 'x', set_at: new Date().toISOString(), via: 'manual' }], pending: [], outcomes: [], runs: [] }));
    assert.equal(store.levelOf('web', 'destructive'), 1);
  });

  it('a change expires, and a stale one (the level moved) is refused', () => {
    let now = Date.parse('2026-12-01T00:00:00Z');
    const store = new AutonomyStore({ stateDir: dir, now: () => now });
    const asked = store.request({ service: 'web', action: 'deploy', level: 3, by: 'a' });
    assert.equal(asked.status, 'pending');
    if (asked.status !== 'pending') return;
    now += 25 * 60 * 60 * 1000;
    assert.equal(store.approve(asked.change.id, { by: 'admin', isAdmin: true, stepUp: 'ok' }).status, 'refused');
    assert.equal(store.levelOf('web', 'deploy'), 1);
  });

  it('lowering applies at once and never below L1 by itself', () => {
    const store = new AutonomyStore({ stateDir: dir });
    const asked = store.request({ service: 'web', action: 'write', level: 4, by: 'a' });
    if (asked.status !== 'pending') throw new Error('expected pending');
    store.approve(asked.change.id, { by: 'admin', isAdmin: true, stepUp: 'ok' });
    assert.equal(store.request({ service: 'web', action: 'write', level: 2, by: 'b' }).status, 'applied');
    assert.equal(store.levelOf('web', 'write'), 2);
    assert.equal(store.lowerOneStep('web', 'write', 'x', 'bad')?.level, 1);
    assert.equal(store.lowerOneStep('web', 'write', 'x', 'bad'), undefined);
    assert.equal(store.levelOf('web', 'write'), 1);
  });

  it('an invalid file reads as everything L1 and is never written over', () => {
    fs.writeFileSync(path.join(dir, 'autonomy.json'), '{ not json');
    const store = new AutonomyStore({ stateDir: dir });
    assert.equal(store.levelOf('web', 'write'), 1);
    assert.notEqual(store.invalid, undefined);
    assert.throws(() => store.request({ service: 'web', action: 'write', level: 0, by: 'a' }));
    assert.equal(fs.readFileSync(path.join(dir, 'autonomy.json'), 'utf8'), '{ not json');
  });

  it('writes autonomy.json with mode 0600', { skip: process.platform === 'win32' }, () => {
    const store = new AutonomyStore({ stateDir: dir });
    store.request({ service: 'web', action: 'write', level: 2, by: 'a' });
    assert.equal(fs.statSync(path.join(dir, 'autonomy.json')).mode & 0o777, 0o600);
  });
});

describe('parseAutonomyCommand', () => {
  it('parses show, set, approve, deny and refuses the rest', () => {
    assert.deepEqual(parseAutonomyCommand('/autonomy'), { action: 'show' });
    assert.deepEqual(parseAutonomyCommand('/autonomy web'), { action: 'show', service: 'web' });
    assert.deepEqual(parseAutonomyCommand('/autonomy set web cache_clear L2'), { action: 'set', service: 'web', actionType: 'cache_clear', level: 2 });
    assert.deepEqual(parseAutonomyCommand('/autonomy approve au_0123abcd'), { action: 'approve', id: 'au_0123abcd' });
    assert.equal(parseAutonomyCommand('/autonomy set web nonsense L2')?.action, 'usage');
    assert.equal(parseAutonomyCommand('/autonomy set web write L9')?.action, 'usage');
    assert.equal(parseAutonomyCommand('/autonomous'), undefined);
    assert.equal(parseAutonomyCommand('restart web'), undefined);
  });
});
