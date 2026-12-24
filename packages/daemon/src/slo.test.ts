import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  FAST_BURN,
  SloConfigSchema,
  appendSample,
  burnRate,
  burnState,
  deployBudgetCheck,
  errorBudget,
  evaluateSlos,
  loadSlos,
  pruneSamples,
  ratioBadFraction,
  readSamples,
  sloStatus,
  uptimeBadFraction,
  uptimeFractions,
  windowMs,
  withWindow,
  type Slo,
  type UptimeSample,
} from './slo';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-25T00:00:00.000Z');
const SETTINGS = SloConfigSchema.parse({});
const SLO: Slo = { service: 'api', objective: 99.9, window: '30d', sli: { source: 'uptime' } };

let dir: string;

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-slo-')));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** One sample a minute over `hours`, with the minutes in `down` (counted back from now) down. */
function samples(hours: number, down: (minutesAgo: number) => boolean): UptimeSample[] {
  const out: UptimeSample[] = [];
  for (let m = hours * 60 - 1; m >= 0; m--) out.push({ t: NOW - m * 60_000, up: !down(m) });
  return out;
}

describe('SLO maths', () => {
  it('turns an objective into a budget and a bad fraction into a burn rate', () => {
    assert.ok(Math.abs(errorBudget(99.9) - 0.001) < 1e-12);
    assert.ok(Math.abs(burnRate(0.002, errorBudget(99.9))! - 2) < 1e-9);
    assert.equal(burnRate(undefined, 0.001), undefined);
    assert.equal(windowMs('30d'), 30 * 24 * HOUR);
    assert.equal(windowMs('6h'), 6 * HOUR);
    assert.equal(burnState(FAST_BURN, 0), 'fast');
    assert.equal(burnState(1, 6), 'slow');
    assert.equal(burnState(1, 1), 'ok');
    assert.equal(burnState(undefined, undefined), 'unknown');
  });

  it('reads the 1h and 6h windows separately (multi-window burn)', () => {
    // 6 bad minutes, all inside the last hour.
    const recent = samples(24, (m) => m < 6);
    const f = uptimeFractions({ ...SLO, window: '1d' }, recent, NOW, 60);
    assert.ok(Math.abs(f.h1! - 6 / 60) < 1e-9);
    assert.ok(Math.abs(f.h6! - 6 / 360) < 1e-9);
    assert.ok(Math.abs(f.window! - 6 / 1440) < 1e-9);
    const status = sloStatus({ ...SLO, objective: 99, window: '1d' }, f, SETTINGS, new Date(NOW));
    assert.ok(Math.abs(status.burn1h! - 10) < 1e-9, '10% bad against a 1% budget');
    assert.ok(Math.abs(status.burn6h! - 6 / 360 / 0.01) < 1e-9);
    assert.equal(status.burn, 'ok', '10x in 1h is under the 14.4 fast line, 1.7x in 6h under the 6 slow line');
    assert.equal(sloStatus({ ...SLO, objective: 99 }, { h1: 0.15, h6: 0.02 }, SETTINGS, new Date(NOW)).burn, 'fast');
    assert.equal(sloStatus({ ...SLO, objective: 99 }, { h1: 0.05, h6: 0.07 }, SETTINGS, new Date(NOW)).burn, 'slow');
    assert.ok(Math.abs(status.budgetRemaining! - (1 - 6 / 1440 / 0.01)) < 1e-9);

    // The same 6 bad minutes five hours ago: no 1h burn, the same 6h burn.
    const older = samples(24, (m) => m >= 300 && m < 306);
    const g = uptimeFractions({ ...SLO, window: '1d' }, older, NOW, 60);
    assert.equal(g.h1, 0);
    assert.ok(Math.abs(g.h6! - 6 / 360) < 1e-9);
  });

  it('marks a low and an exhausted budget, and is "unknown" without data', () => {
    const low = sloStatus(SLO, { window: 0.0008 }, SETTINGS, new Date(NOW));
    assert.ok(low.low && !low.exhausted, '20% left is below 25%');
    const gone = sloStatus(SLO, { window: 0.002 }, SETTINGS, new Date(NOW));
    assert.ok(gone.low && gone.exhausted);
    const fine = sloStatus(SLO, { window: 0.0001 }, SETTINGS, new Date(NOW));
    assert.ok(!fine.low);
    const none = sloStatus(SLO, {}, SETTINGS, new Date(NOW));
    assert.equal(none.budgetRemaining, undefined);
    assert.equal(none.low, false);
    assert.ok(none.notes.includes('no data for the window yet'));
  });

  it('reads a Prometheus ratio and its $window', () => {
    assert.equal(withWindow('sum(increase(ok[$window])) / x[$window]', '6h'), 'sum(increase(ok[6h])) / x[6h]');
    assert.ok(Math.abs(ratioBadFraction(999, 1000)! - 0.001) < 1e-12);
    assert.equal(ratioBadFraction(1, 0), undefined);
    assert.equal(ratioBadFraction(undefined, 10), undefined);
  });
});

describe('deploys and the error budget', () => {
  it('adds an "error budget low" reason below 25% and never blocks on its own', () => {
    const low = sloStatus(SLO, { window: 0.0008 }, SETTINGS, new Date(NOW));
    const gone = sloStatus({ ...SLO, service: 'web' }, { window: 0.002 }, SETTINGS, new Date(NOW));
    const fine = sloStatus({ ...SLO, service: 'db' }, { window: 0 }, SETTINGS, new Date(NOW));
    const check = deployBudgetCheck([low, gone, fine], SETTINGS);
    assert.equal(check.block, undefined);
    assert.equal(check.reasons.length, 2);
    assert.ok(check.reasons[0]!.startsWith('error budget low: api has 20.0%'));
    assert.ok(check.reasons[1]!.includes('web has 0.0%'));
    assert.deepEqual(deployBudgetCheck([fine], SETTINGS), { reasons: [] });
  });

  it('blocks only with block_when_exhausted and an exhausted budget', () => {
    const settings = SloConfigSchema.parse({ block_when_exhausted: true });
    const low = sloStatus(SLO, { window: 0.0008 }, settings, new Date(NOW));
    assert.equal(deployBudgetCheck([low], settings).block, undefined);
    const gone = sloStatus(SLO, { window: 0.002 }, settings, new Date(NOW));
    assert.match(deployBudgetCheck([gone], settings).block ?? '', /exhausted for api/);
  });
});

describe('slos.json and the samples', () => {
  it('is "missing" without a file and says what is wrong with a bad one', () => {
    assert.equal(loadSlos(dir).status, 'missing');
    fs.writeFileSync(path.join(dir, 'slos.json'), JSON.stringify({ slos: [{ service: 'api', objective: 120, sli: { source: 'uptime' } }] }));
    const bad = loadSlos(dir);
    assert.equal(bad.status, 'invalid');
    fs.writeFileSync(path.join(dir, 'slos.json'), JSON.stringify({ slos: [{ service: 'api', objective: 99.9, sli: { source: 'uptime' } }] }));
    const ok = loadSlos(dir);
    assert.equal(ok.status, 'ok');
    assert.equal(ok.slos[0]!.window, '30d');
  });

  it('records, reads and prunes uptime samples', () => {
    appendSample(dir, 'api', { t: NOW - 2 * HOUR, up: true });
    appendSample(dir, 'api', { t: NOW - HOUR, up: false });
    appendSample(dir, 'api', { t: NOW, up: true });
    assert.equal(readSamples(dir, 'api', 0).length, 3);
    assert.equal(pruneSamples(dir, 'api', NOW, 90 * 60_000), 2);
    const left = readSamples(dir, 'api', 0);
    assert.deepEqual(left.map((s) => s.up), [false, true]);
    assert.deepEqual(uptimeBadFraction(left, NOW, 2 * HOUR), { bad: 0.5, count: 2 });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dir, 'slo', 'api.jsonl')).mode & 0o777, 0o600);
    }
    assert.throws(() => appendSample(dir, '../etc', { t: NOW, up: true }));
  });

  it('evaluates uptime and Prometheus SLIs, and notes a missing Prometheus', async () => {
    fs.writeFileSync(
      path.join(dir, 'slos.json'),
      JSON.stringify({
        slos: [
          { service: 'api', objective: 99, window: '1d', sli: { source: 'uptime' } },
          { service: 'web', objective: 99.9, window: '30d', sli: { source: 'prometheus', good_query: 'good[$window]', total_query: 'total[$window]' } },
        ],
      }),
    );
    for (const sample of samples(24, (m) => m < 6)) appendSample(dir, 'api', sample);
    const queries: string[] = [];
    const { statuses } = await evaluateSlos({
      stateDir: dir,
      settings: SETTINGS,
      now: () => new Date(NOW),
      promScalar: async (query) => {
        queries.push(query);
        return query.startsWith('good') ? 9995 : 10_000;
      },
    });
    assert.equal(statuses.length, 2);
    assert.ok(Math.abs(statuses[0]!.burn1h! - 10) < 1e-9);
    assert.ok(Math.abs(statuses[1]!.budgetRemaining! - 0.5) < 1e-9);
    assert.deepEqual(queries, ['good[30d]', 'total[30d]', 'good[1h]', 'total[1h]', 'good[6h]', 'total[6h]']);

    const offline = await evaluateSlos({ stateDir: dir, settings: SETTINGS, now: () => new Date(NOW) });
    assert.equal(offline.statuses[1]!.budgetRemaining, undefined);
    assert.ok(offline.statuses[1]!.notes.some((note) => note.includes('not connected')));
  });
});
