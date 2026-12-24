import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalog, type Catalog } from './catalog';
import { RepeatCounter, formatTriage, isWorkingHours, triage } from './triage';

function catalog(): Catalog {
  const result = buildCatalog({
    services: [
      { name: 'postgres', tier: 1 },
      { name: 'api', tier: 1, depends_on: ['postgres'] },
      { name: 'web', tier: 1, depends_on: ['api'] },
      { name: 'admin', tier: 3, depends_on: ['api'] },
      { name: 'worker', tier: 2, depends_on: ['postgres'] },
      { name: 'reports', tier: 4, depends_on: ['worker'] },
      { name: 'cron', tier: 4 },
    ],
  });
  if (!result.ok) throw new Error(result.reason);
  return result.catalog;
}

// A Wednesday, local time: 10:00 is working hours, 23:00 is not.
const DAY = new Date(2026, 11, 23, 10, 0, 0);
const NIGHT = new Date(2026, 11, 23, 23, 0, 0);
const SATURDAY = new Date(2026, 11, 26, 10, 0, 0);

describe('triage', () => {
  it('a critical alert on a tier 1 service with a wide blast radius is SEV1, act now', () => {
    const result = triage({ level: 'critical', service: 'postgres', key: 'k' }, { catalog: catalog(), now: NIGHT });
    assert.equal(result.severity, 'SEV1');
    assert.equal(result.action, 'act-now');
    assert.equal(result.score, 4 + 2 + 2);
    assert.ok(result.reasons.includes('5 services depend on it (+2)'));
  });

  it('an error on a tier 1 service with two dependents is SEV1, a warning SEV2', () => {
    const result = triage({ level: 'error', service: 'api', key: 'k' }, { catalog: catalog(), now: NIGHT });
    assert.equal(result.score, 3 + 2 + 1);
    assert.equal(result.severity, 'SEV1');
    const warning = triage({ level: 'warning', service: 'api', key: 'k' }, { catalog: catalog(), now: NIGHT });
    assert.equal(warning.severity, 'SEV2');
    assert.equal(warning.action, 'act-now');
  });

  it('SEV3 acts now in working hours and waits outside them and at weekends', () => {
    const alert = { level: 'error' as const, service: 'cron', key: 'k' };
    const c = catalog();
    // error 3, tier 4 -1, no dependents: 2, so SEV4; an unknown service keeps 3.
    assert.equal(triage(alert, { catalog: c, now: DAY }).severity, 'SEV4');
    const unknown = { level: 'error' as const, service: 'billing', key: 'k' };
    assert.equal(triage(unknown, { catalog: c, now: DAY }).severity, 'SEV3');
    assert.equal(triage(unknown, { catalog: c, now: DAY }).action, 'act-now');
    assert.equal(triage(unknown, { catalog: c, now: NIGHT }).action, 'defer');
    assert.equal(triage(unknown, { catalog: c, now: SATURDAY }).action, 'defer');
    assert.equal(triage(unknown, { catalog: c, now: SATURDAY, hours: { start: 8, end: 20, weekendsOff: false } }).action, 'act-now');
  });

  it('repeats raise the score, and every point is a reason', () => {
    const once = triage({ level: 'error', key: 'k' }, { repeats24h: 1, now: DAY });
    const often = triage({ level: 'error', key: 'k' }, { repeats24h: 6, now: DAY });
    assert.equal(often.score, once.score + 1);
    assert.ok(often.reasons.includes('fired 6 times in 24 hours (+1)'));
    assert.match(formatTriage(often), /^SEV2, act now: error alert [(][+]3[)]/);
  });

  it('is deterministic and needs no catalog', () => {
    const a = triage({ level: 'warning', key: 'k' }, { now: DAY });
    const b = triage({ level: 'warning', key: 'k' }, { now: DAY });
    assert.deepEqual(a, b);
    assert.equal(a.severity, 'SEV4');
    assert.equal(a.action, 'defer');
  });

  it('working hours', () => {
    assert.equal(isWorkingHours(DAY), true);
    assert.equal(isWorkingHours(NIGHT), false);
    assert.equal(isWorkingHours(SATURDAY), false);
  });
});

describe('RepeatCounter', () => {
  it('counts firings in the window and forgets older ones', () => {
    const counter = new RepeatCounter(1000);
    assert.equal(counter.note('a', 0), 1);
    assert.equal(counter.note('a', 500), 2);
    assert.equal(counter.note('b', 600), 1);
    assert.equal(counter.note('a', 1400), 2, 'the first one is older than the window');
  });

  it('keeps a bounded number of keys', () => {
    const counter = new RepeatCounter(1000, 3);
    for (const key of ['a', 'b', 'c', 'd']) counter.note(key, 0);
    assert.equal(counter.note('a', 1), 1, 'the oldest key was dropped');
  });
});
