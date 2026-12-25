import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AuditLog, type AuditInput } from './audit-log';
import { DELEGATION_ID_PATTERN, DelegationError, DelegationStore, formatDelegation, validateContract } from './delegations';

let dir: string;
let clock: number;

function store(audits?: AuditInput[]): DelegationStore {
  return new DelegationStore({ stateDir: dir, now: () => new Date(clock), ...(audits === undefined ? {} : { audit: (a) => audits.push(a) }) });
}

const CONTRACT = { task: 'Triage the 502s', allowedSkills: ['triage'], timeLimitMinutes: 10, costCapUsd: 2 };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-delegations-'));
  clock = Date.parse('2026-12-25T10:00:00Z');
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('delegation contracts', () => {
  it('validates the contract strictly', () => {
    assert.throws(() => validateContract({ ...CONTRACT, allowedSkills: [] }), DelegationError);
    assert.throws(() => validateContract({ ...CONTRACT, timeLimitMinutes: 0 }), DelegationError);
    assert.throws(() => validateContract({ ...CONTRACT, costCapUsd: -1 }), DelegationError);
    assert.throws(() => validateContract({ ...CONTRACT, approve: true }), DelegationError, 'no unknown fields');
    assert.deepEqual(validateContract(CONTRACT), CONTRACT);
  });

  it('stores it with an id and an expiry, owner-only, and audits it in the real log', () => {
    const s = new DelegationStore({ stateDir: dir, now: () => new Date(clock) });
    const d = s.create('a2a', 'https://peer.example.com/.well-known/agent-card.json', CONTRACT, 'cli');
    assert.match(d.id, DELEGATION_ID_PATTERN);
    assert.equal(d.expiresAt, '2026-12-25T10:10:00.000Z');
    if (process.platform !== 'win32') assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
    const entries = new AuditLog({ stateDir: dir }).entries().filter((e) => e.type === 'delegation');
    assert.equal(entries[0]?.detail['step'], 'created');
    assert.equal(entries[0]?.target, d.id);
    assert.match(formatDelegation(d), /active/);
  });

  it('expires past the time limit, and an expired one is not active', () => {
    const audits: AuditInput[] = [];
    const s = store(audits);
    const d = s.create('a2a', 'peer', CONTRACT, 'cli');
    clock += 9 * 60_000;
    assert.equal(s.checkActive(d.id).ok, true);
    clock += 60_000;
    const check = s.checkActive(d.id);
    assert.equal(check.ok, false);
    assert.equal(s.get(d.id)?.state, 'expired');
    assert.ok(audits.some((a) => a.detail?.['step'] === 'expired'));
  });

  it('cancels an active one, once, and audits who did it', () => {
    const audits: AuditInput[] = [];
    const s = store(audits);
    const d = s.create('handoff', 'github:acme/api', CONTRACT, 'cli');
    assert.equal(s.cancel(d.id, 'cli').state, 'cancelled');
    assert.throws(() => s.cancel(d.id, 'cli'), /already cancelled/);
    assert.throws(() => s.cancel('dl_nothere', 'cli'), /dl_/);
    assert.equal(s.checkActive(d.id).ok, false);
    assert.ok(audits.some((a) => a.detail?.['step'] === 'cancelled' && a.actor === 'cli'));
  });

  it('flags a result from a skill outside the contract and a cost over the cap', () => {
    const s = store();
    const a = s.create('a2a', 'peer', CONTRACT, 'cli');
    assert.equal(s.checkSkill(a.id, 'triage').ok, true);
    assert.equal(s.checkSkill(a.id, 'deploy').ok, false);
    assert.equal(s.get(a.id)?.state, 'flagged');
    const b = s.create('a2a', 'peer', CONTRACT, 'cli');
    assert.equal(s.recordCost(b.id, 1.5).ok, true);
    assert.equal(s.recordCost(b.id, 2.5).ok, false);
    assert.match(s.get(b.id)?.flags.join(' ') ?? '', /cap/);
    const c = s.create('a2a', 'peer', CONTRACT, 'cli');
    assert.equal(s.recordCost(c.id, Number.NaN).ok, false);
  });

  it('a finished delegation stays finished', () => {
    const s = store();
    const d = s.create('a2a', 'peer', CONTRACT, 'cli');
    s.finish(d.id, 'completed');
    s.finish(d.id, 'failed');
    assert.equal(s.get(d.id)?.state, 'completed');
    assert.equal(s.checkSkill(d.id, 'triage').ok, false);
  });

  it('ignores a corrupt file rather than trusting it', () => {
    fs.writeFileSync(path.join(dir, 'delegations.json'), '[{"id":"dl_000000000000","state":"active"}');
    assert.deepEqual(store().list(), []);
  });
});
