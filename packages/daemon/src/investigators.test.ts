import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { DEFAULT_INVESTIGATOR_SETTINGS, Investigators, diskGrowth, latencyCreep, memoryGrowth, monotonicGrowth, type Finding, type Point } from './investigators';
import { SignalSnapshots, predict } from './predictions';
import { changeRiskReasons, scoreChange } from './change-risk';

const HOUR = 60 * 60 * 1000;
const START = Date.parse('2026-12-01T00:00:00Z');
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-investigators-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function series(values: number[], step = HOUR / 2): Point[] {
  return values.map((value, i) => ({ at: START + i * step, value }));
}

describe('investigators: the signals', () => {
  it('memory growth needs a monotonic rise over hours, not one spike', () => {
    const rising = series([40, 41, 43, 44, 46, 47, 49, 50, 52, 53]);
    const found = memoryGrowth(rising, DEFAULT_INVESTIGATOR_SETTINGS);
    assert.equal(found?.key, 'memory');
    assert.ok(found?.evidence.some((line) => line.includes('hourly averages')));
    const dip = series([40, 41, 43, 44, 39, 47, 49, 50, 52, 53]);
    assert.equal(memoryGrowth(dip, DEFAULT_INVESTIGATOR_SETTINGS), undefined);
    const flat = series([40, 40, 40, 40, 40, 40, 40, 40, 40, 41]);
    assert.equal(memoryGrowth(flat, DEFAULT_INVESTIGATOR_SETTINGS), undefined);
  });

  it('p95 creep from the uptime hours; disk from the forecast', () => {
    const hours = [100, 110, 130, 150, 180].map((p95, i) => ({ hour: START + i * HOUR, p95 }));
    assert.equal(latencyCreep('api', hours, DEFAULT_INVESTIGATOR_SETTINGS)?.key, 'latency:api');
    assert.equal(latencyCreep('api', hours.slice(0, 3), DEFAULT_INVESTIGATOR_SETTINGS), undefined);
    const disks = diskGrowth([{ resource: 'disk:/', label: 'Disk /', status: 'filling', current: 80, daysToFull: 6, slopePerDay: 2 }, { resource: 'disk:/data', label: 'Disk /data', status: 'steady', current: 50 }], DEFAULT_INVESTIGATOR_SETTINGS);
    assert.deepEqual(disks.map((finding) => finding.key), ['disk:/']);
  });

  it('monotonicGrowth refuses too few points and a zero start', () => {
    assert.equal(monotonicGrowth(series([1, 2]), 3, 10), undefined);
    assert.equal(monotonicGrowth(series([0, 5, 10]), 3, 10), undefined);
  });
});

describe('investigators: never act, never page, rate-limited', () => {
  it('the only thing a run does is openNote, once per signal per day', async () => {
    let now = START + 10 * HOUR;
    const notes: Finding[] = [];
    // The deps are the whole capability: sources to read and openNote. Nothing else is reachable.
    const deps = {
      stateDir: dir,
      sources: { memory: () => series([40, 41, 43, 44, 46, 47, 49, 50, 52, 53]) },
      openNote: (finding: Finding) => {
        notes.push(finding);
        return 'inc-' + notes.length;
      },
      now: () => now,
    };
    assert.deepEqual(Object.keys(deps).sort(), ['now', 'openNote', 'sources', 'stateDir']);
    const investigators = new Investigators(deps);
    const first = await investigators.tick();
    assert.equal(first.opened.length, 1);
    const second = await investigators.tick();
    assert.deepEqual(second.rateLimited, ['memory']);
    assert.equal(notes.length, 1);
    now += 25 * HOUR;
    await investigators.tick();
    assert.equal(notes.length, 2);
  });

  it('a note that failed to open is tried again, and a throwing source is skipped', async () => {
    let fail = true;
    const opened: string[] = [];
    const investigators = new Investigators({
      stateDir: dir,
      sources: {
        memory: () => series([40, 41, 43, 44, 46, 47, 49, 50, 52, 53]),
        latency: () => {
          throw new Error('no uptime file');
        },
      },
      openNote: (finding) => {
        if (fail) throw new Error('store full');
        opened.push(finding.key);
        return 'inc-1';
      },
      now: () => START,
    });
    assert.equal((await investigators.tick()).opened.length, 0);
    fail = false;
    assert.equal((await investigators.tick()).opened.length, 1);
    assert.deepEqual(opened, ['memory']);
  });
});

describe('predictions: warnings with evidence', () => {
  it('warns only with enough matching incidents, and names the exact signals and incidents', () => {
    const snapshots = new SignalSnapshots(dir);
    snapshots.record({ incidentId: 'inc-20261101-aaaaaa', title: 'API out of memory', at: '2026-11-01T00:00:00Z', signals: { memory_growth_pct: 30, p95_growth_pct: 40 } });
    assert.equal(predict({ memory_growth_pct: 25, p95_growth_pct: 50 }, snapshots.all()), undefined);
    snapshots.record({ incidentId: 'inc-20261115-bbbbbb', title: 'API slow then down', at: '2026-11-15T00:00:00Z', signals: { memory_growth_pct: 15, p95_growth_pct: 30 } });
    snapshots.record({ incidentId: 'inc-20261120-cccccc', title: 'Disk full', at: '2026-11-20T00:00:00Z', signals: { disk_percent: 99 } });
    assert.equal(snapshots.record({ incidentId: 'inc-20261120-cccccc', title: 'again', at: '2026-11-20T00:00:00Z', signals: {} }), false);
    const prediction = predict({ memory_growth_pct: 25, p95_growth_pct: 50, disk_percent: 40 }, snapshots.all(), { findRunbook: () => 'memory-leak' });
    assert.ok(prediction !== undefined);
    if (prediction === undefined) return;
    assert.match(prediction.text, new RegExp('preceded 2 outages [(]inc-20261115-bbbbbb, inc-20261101-aaaaaa|preceded 2 outages [(]inc-20261101-aaaaaa, inc-20261115-bbbbbb'));
    assert.deepEqual(prediction.signals.map((signal) => signal.name), ['memory_growth_pct', 'p95_growth_pct']);
    assert.ok(prediction.confidence > 0 && prediction.confidence < 1);
    assert.equal(prediction.runbook, 'memory-leak');
    assert.match(prediction.text, new RegExp('A warning only'));
    assert.equal(predict({ disk_percent: 10 }, snapshots.all()), undefined);
  });
});

describe('change risk: only ever adds reasons', () => {
  const quiet = { components: [{ name: 'docs', tier: 4 }], at: new Date('2026-12-02T11:00:00Z'), timeZone: 'UTC', freezeActive: false, openIncidents: 0 };

  it('a small change on a quiet Wednesday adds nothing', () => {
    const risk = scoreChange({ ...quiet, files: 1, linesChanged: 10 });
    assert.equal(risk.level, 'low');
    assert.deepEqual(changeRiskReasons(risk), []);
  });

  it('a big tier-1 change in a freeze with incidents open is high, adds a reason and suggests a canary', () => {
    const risk = scoreChange({ files: 40, linesChanged: 2000, components: [{ name: 'checkout', tier: 1, pastFailures: 3 }], at: new Date('2026-12-05T23:00:00Z'), timeZone: 'UTC', freezeActive: true, errorBudgetRemaining: 0.1, openIncidents: 2 });
    assert.equal(risk.level, 'high');
    assert.equal(risk.canary, true);
    const reasons = changeRiskReasons(risk);
    assert.equal(reasons.length, 1);
    assert.match(reasons[0] as string, new RegExp('^high change risk [(]score [0-9]+/100[)]'));
    assert.match(reasons[0] as string, new RegExp('canary'));
  });

  it('the result type has no way to remove a reason: reasons are what is returned, never fewer', () => {
    for (const lines of [0, 50, 500, 5000]) {
      const reasons = changeRiskReasons(scoreChange({ ...quiet, linesChanged: lines }));
      assert.ok(Array.isArray(reasons));
      assert.ok(reasons.every((reason) => reason.startsWith('high change risk')));
    }
  });
});
