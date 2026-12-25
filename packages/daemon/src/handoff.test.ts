import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { DelegationStore } from './delegations';
import { HANDOFF_SKILL, HandoffStore, buildBrief, codeBlock, issueCall, matchHandoffPrs, parseHandoffCommand, watchHandoff, type HandoffRecord } from './handoff';
import type { Incident } from './incidents';
import { ALWAYS_APPROVE } from './mcp-guy';

const NL = String.fromCharCode(10);
const BT = '`';
let dir: string;
let clock: number;

const INCIDENT: Incident = {
  version: 1,
  id: 'inc-20261225-abcdef',
  title: 'API 502s after deploy',
  severity: 'SEV2',
  status: 'investigating',
  service: 'api',
  startedAt: '2026-12-25T09:00:00.000Z',
  owner: '42',
  events: [
    { id: 'ev-1', at: '2026-12-25T09:00:00.000Z', kind: 'alert', by: 'system', text: 'nginx: upstream prematurely closed ' + BT.repeat(5) + ' end' },
    { id: 'ev-2', at: '2026-12-25T09:01:00.000Z', kind: 'note', by: '42', text: 'token sk-' + 'proj-' + 'Q'.repeat(40) + ' seen in log' },
  ],
} as unknown as Incident;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-handoff-'));
  clock = Date.parse('2026-12-25T10:00:00Z');
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('/handoff parsing', () => {
  it('reads incident and CI subjects, labels and --file', () => {
    assert.deepEqual(parseHandoffCommand('/handoff inc-20261225-abcdef --label codex'), { kind: 'create', subject: { incident: 'inc-20261225-abcdef' }, label: 'codex', fileOnly: false });
    assert.deepEqual(parseHandoffCommand('/handoff ci acme/api@abc1234 --file'), { kind: 'create', subject: { ci: { repo: 'acme/api', sha: 'abc1234' } }, fileOnly: true });
    assert.deepEqual(parseHandoffCommand('/handoff status ho_0011aabb'), { kind: 'status', id: 'ho_0011aabb' });
    assert.deepEqual(parseHandoffCommand('/handoffs'), { kind: 'list' });
    assert.equal(parseHandoffCommand('/handoff ci acme/../x@abc1234')?.kind, 'usage');
    assert.equal(parseHandoffCommand('/handoff ci acme/api@nothex')?.kind, 'usage');
    assert.equal(parseHandoffCommand('handoff x'), undefined);
  });
});

describe('the brief', () => {
  it('fences the evidence so its backticks cannot close the block, and redacts secrets', () => {
    const brief = buildBrief({ id: 'ho_0011aabb', delegationId: 'dl_000000000001', incident: INCIDENT, logs: ['line one'], failingOutput: 'expected 3 to equal 4', suspectedFiles: ['src/a.ts'], timeLimitMinutes: 60, now: new Date(clock) });
    assert.match(brief.title, /ho_0011aabb/);
    assert.ok(brief.body.includes(BT.repeat(6) + 'text'), 'a fence longer than the five backticks inside');
    assert.equal(brief.body.includes('Q'.repeat(40)), false);
    assert.match(brief.body, /Do not merge/);
    assert.match(brief.body, /Failing test output/);
    assert.match(brief.body, /60 minutes/);
    const block = codeBlock('a' + NL + BT.repeat(3) + NL + 'b');
    assert.ok(block.startsWith(BT.repeat(4) + 'text'));
  });

  it('the issue is create_issue, which the approval gate always asks for', () => {
    const call = issueCall('acme/api', { title: 't', body: 'b' }, 'claude-code', 'gh');
    assert.equal(call.tool, 'create_issue');
    assert.deepEqual(call.args, { owner: 'acme', repo: 'api', title: 't', body: 'b', labels: ['claude-code'] });
    assert.ok(ALWAYS_APPROVE.has('create_issue'));
  });
});

describe('watching for the pull request', () => {
  function setup(): { record: HandoffRecord; delegations: DelegationStore } {
    const delegations = new DelegationStore({ stateDir: dir, now: () => new Date(clock), audit: () => undefined });
    const d = delegations.create('handoff', 'github:acme/api', { task: 'fix', allowedSkills: [HANDOFF_SKILL], timeLimitMinutes: 30 }, '42');
    const store = new HandoffStore(dir);
    const record = store.save({ id: 'ho_0011aabb', delegationId: d.id, subject: 's', repo: 'acme/api', label: 'codex', createdAt: new Date(clock).toISOString(), createdBy: '42' }, '# brief');
    return { record, delegations };
  }

  it('matches PRs by the hand-off id in the title or branch', () => {
    const prs = matchHandoffPrs({ pullRequests: [
      { number: 1, title: 'Unrelated', branch: 'main' },
      { number: 2, title: 'Fix 502 (ho_0011aabb)', branch: 'fix' },
      { number: 3, title: 'Fix', branch: 'codex/ho_0011aabb' },
    ] }, 'ho_0011aabb');
    assert.deepEqual(prs.map((p) => p.number), [2, 3]);
  });

  it('only reads, and reports the PR with its checks', async () => {
    const { record, delegations } = setup();
    const called: string[] = [];
    const result = await watchHandoff(record, {
      hub: {
        callTool: async (name) => {
          called.push(name);
          if (name === 'list_prs') return { text: JSON.stringify({ pullRequests: [{ number: 7, title: 'ho_0011aabb fix', branch: 'b', url: 'https://github.com/acme/api/pull/7' }] }) };
          return { text: 'passing' };
        },
      },
      delegations,
      parse: (t) => JSON.parse(t),
    });
    assert.equal(result.status, 'found');
    assert.match(result.message, /never merges/);
    assert.deepEqual(called, ['list_prs', 'ci_status']);
  });

  it('stops after the contract time limit, and after a cancel', async () => {
    const { record, delegations } = setup();
    const hub = { callTool: async () => { throw new Error('must not be called'); } };
    clock += 31 * 60_000;
    const expired = await watchHandoff(record, { hub, delegations, parse: JSON.parse });
    assert.equal(expired.status, 'expired');
    clock -= 31 * 60_000;
    const fresh = setup();
    fresh.delegations.cancel(fresh.record.delegationId, 'cli');
    assert.equal((await watchHandoff(fresh.record, { hub, delegations: fresh.delegations, parse: JSON.parse })).status, 'stopped');
  });

  it('the brief and the record are owner-only', { skip: process.platform === 'win32' }, () => {
    const { record } = setup();
    assert.equal(fs.statSync(record.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(dir, 'handoffs.json')).mode & 0o777, 0o600);
  });
});
