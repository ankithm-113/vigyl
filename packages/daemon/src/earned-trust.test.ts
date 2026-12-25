import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AutonomyStore } from './autonomy';
import { EarnedTrust } from './earned-trust';

let dir: string;
let now: number;
let alerts: string[];
let proposals: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-trust-'));
  now = Date.parse('2026-12-01T10:00:00Z');
  alerts = [];
  proposals = [];
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup(successes = 3): { store: AutonomyStore; trust: EarnedTrust } {
  const store = new AutonomyStore({ stateDir: dir, now: () => now });
  const trust = new EarnedTrust({
    store,
    settings: { successes_to_propose: successes, window_minutes: 30 },
    alert: (title) => alerts.push(title),
    propose: (title, text) => proposals.push(title + ' | ' + text),
    now: () => now,
  });
  return { store, trust };
}

function tick(): void {
  now += 60_000;
}

describe('earned trust', () => {
  it('proposes after N successes and NEVER applies the raise itself', () => {
    const { store, trust } = setup(3);
    trust.success('web', 'cache_clear');
    tick();
    trust.success('web', 'cache_clear');
    tick();
    assert.equal(proposals.length, 0);
    const event = trust.success('web', 'cache_clear');
    assert.equal(event.kind, 'proposed');
    assert.equal(proposals.length, 1);
    assert.match(proposals[0] as string, new RegExp('3 successes in a row'));
    assert.match(proposals[0] as string, new RegExp('/autonomy approve au_[0-9a-f]{8}'));
    // Still L1: a proposal is not a change.
    assert.equal(store.levelOf('web', 'cache_clear'), 1);
    // More successes do not stack more proposals, and never apply one.
    for (let i = 0; i < 10; i += 1) {
      tick();
      trust.success('web', 'cache_clear');
    }
    assert.equal(proposals.length, 1);
    assert.equal(store.levelOf('web', 'cache_clear'), 1);
    // A person's approval is what applies it, with the evidence kept on the change.
    const change = store.pending()[0];
    assert.equal(change?.source, 'earned_trust');
    assert.equal(change?.evidence?.successes, 3);
    assert.equal(store.approve(change?.id ?? '', { by: 'admin', isAdmin: true, stepUp: 'not_required' }).status, 'applied');
    assert.equal(store.levelOf('web', 'cache_clear'), 2);
  });

  it('a bad outcome in the streak means no proposal', () => {
    const { trust } = setup(2);
    trust.success('web', 'restart');
    tick();
    trust.bad('web', 'restart', 'failure');
    tick();
    trust.success('web', 'restart');
    assert.equal(proposals.length, 0);
    tick();
    assert.equal(trust.success('web', 'restart').kind, 'proposed');
  });

  it('one bad outcome lowers the level by one, at once, with an alert', () => {
    const { store, trust } = setup(1);
    const asked = store.request({ service: 'web', action: 'write', level: 3, by: 'a' });
    if (asked.status !== 'pending') throw new Error('expected pending');
    store.approve(asked.change.id, { by: 'admin', isAdmin: true, stepUp: 'ok' });
    tick();
    const event = trust.bad('web', 'write', 'rollback', 'deploy-1');
    assert.deepEqual(event, { kind: 'lowered', from: 3, to: 2 });
    assert.equal(store.levelOf('web', 'write'), 2);
    assert.equal(alerts.length, 1);
    tick();
    trust.bad('web', 'write', 'failure');
    assert.equal(store.levelOf('web', 'write'), 1);
    // At L1 there is nothing lower to go (L0 is only a person's choice).
    tick();
    assert.equal(trust.bad('web', 'write', 'failure').kind, 'recorded');
    assert.equal(store.levelOf('web', 'write'), 1);
  });

  it('an incident within the window lowers what ran on the service; one outside does not', () => {
    const { store, trust } = setup(100);
    for (const action of ['cache_clear', 'deploy'] as const) {
      const asked = store.request({ service: 'api', action, level: 2, by: 'a' });
      if (asked.status !== 'pending') throw new Error('expected pending');
      store.approve(asked.change.id, { by: 'admin', isAdmin: true, stepUp: 'ok' });
    }
    tick();
    trust.success('api', 'cache_clear');
    now += 60 * 60_000;
    trust.success('api', 'deploy');
    tick();
    const events = trust.incident('api', now, 'inc-20261201-abcdef');
    assert.equal(events.length, 1);
    assert.equal(store.levelOf('api', 'deploy'), 1);
    assert.equal(store.levelOf('api', 'cache_clear'), 2);
  });

  it('a pending raise is dropped when the level is lowered', () => {
    const { store, trust } = setup(1);
    assert.equal(trust.success('web', 'log_rotate').kind, 'proposed');
    assert.equal(store.pending().length, 1);
    const asked = store.request({ service: 'web', action: 'log_rotate', level: 0, by: 'person' });
    assert.equal(asked.status, 'applied');
    assert.equal(store.pending().length, 0);
  });

  it('never tracks reads or destructive actions', () => {
    const { store, trust } = setup(1);
    assert.equal(trust.success('web', 'destructive').kind, 'ignored');
    assert.equal(trust.success('web', 'read').kind, 'ignored');
    assert.equal(store.outcomes().length, 0);
  });
});
