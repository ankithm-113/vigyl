import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  ForecastAlerter,
  HISTORY_STEP_MS,
  HealthHistory,
  countEstablished,
  establishedConnections,
  forecastAlertsPath,
  forecastAll,
  forecastSeries,
  formatForecasts,
  historyPath,
  linearRegression,
  suggestFix,
  type HistorySample,
} from './forecast';
import type { Runbook } from './runbooks';

const NL = String.fromCharCode(10);
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-forecast-'));
  roots.push(dir);
  return dir;
}

/** Disk readings every 6 hours over `days` days, rising `perDay` points a day from `start`, with optional wobble. */
function diskSeries(days: number, start: number, perDay: number, wobble = 0): HistorySample[] {
  const out: HistorySample[] = [];
  for (let hours = 0; hours <= days * 24; hours += 6) {
    const at = NOW - days * DAY + hours * 3_600_000;
    const swing = wobble === 0 ? 0 : (hours / 6) % 2 === 0 ? wobble : -wobble;
    out.push({ at, memory: 40, disks: [{ mount: '/', percent: start + (perDay * hours) / 24 + swing }] });
  }
  return out;
}

describe('the regression', () => {
  it('fits an exact line with R² 1', () => {
    const fit = linearRegression([{ x: 0, y: 1 }, { x: 1, y: 3 }, { x: 2, y: 5 }]);
    assert.equal(fit?.slope, 2);
    assert.equal(fit?.intercept, 1);
    assert.equal(fit?.r2, 1);
  });

  it('gives R² near 0 for noise around a flat line, and undefined for a constant', () => {
    const noisy = linearRegression([{ x: 0, y: 5 }, { x: 1, y: 1 }, { x: 2, y: 5 }, { x: 3, y: 1 }, { x: 4, y: 5 }]);
    assert.ok((noisy?.r2 ?? 1) < 0.1);
    assert.equal(linearRegression([{ x: 0, y: 7 }, { x: 1, y: 7 }])?.r2, undefined);
    assert.equal(linearRegression([{ x: 0, y: 7 }]), undefined);
  });
});

describe('forecasts', () => {
  it('says "Disk / will be full in about 6 days (R² 1.00, 14 days of data)"', () => {
    // 66 % fourteen days ago, +2 points a day: 94 % now, 100 % in 3 days. Use 1 point a day from 80: 94 now, 6 days left.
    const [disk] = forecastAll(diskSeries(14, 80, 1), { now: NOW }).filter((f) => f.kind === 'disk');
    assert.equal(disk?.status, 'filling');
    assert.equal(disk?.daysToFull, 6);
    assert.equal(disk?.text, 'Disk / will be full in about 6 days (R² 1.00, 14 days of data).');
  });

  it('says not enough data under 3 days, however good the fit', () => {
    const [disk] = forecastAll(diskSeries(2, 80, 5), { now: NOW });
    assert.equal(disk?.status, 'not_enough_data');
    assert.match(disk?.text ?? '', new RegExp('not enough data [(]2 of 3 days needed[)]'));
  });

  it('says not enough data when R² is under 0.7', () => {
    const [disk] = forecastAll(diskSeries(10, 50, 0.1, 8), { now: NOW });
    assert.equal(disk?.status, 'not_enough_data');
    assert.ok((disk?.r2 ?? 1) < 0.7);
    assert.match(disk?.text ?? '', new RegExp('R² under 0.7'));
  });

  it('calls a flat or falling resource steady', () => {
    const memory = forecastAll(diskSeries(5, 50, 0), { now: NOW }).find((f) => f.kind === 'memory');
    assert.equal(memory?.status, 'steady');
    const falling = forecastSeries('disk:/', 'disk', 'Disk /', [0, 1, 2, 3, 4].map((d) => ({ at: NOW - (4 - d) * DAY, value: 90 - d })), 100, NOW);
    assert.equal(falling.status, 'steady');
    assert.match(falling.text, new RegExp('not growing'));
  });

  it('forecasts connections only against a configured limit', () => {
    const series = [0, 1, 2, 3, 4].map((d) => ({ at: NOW - (4 - d) * DAY, connections: 100 + d * 50 }));
    const open = forecastAll(series, { now: NOW }).find((f) => f.kind === 'connections');
    assert.equal(open?.daysToFull, undefined);
    assert.match(open?.text ?? '', new RegExp('no limit set'));
    const limited = forecastAll(series, { now: NOW, connectionsLimit: 500 }).find((f) => f.kind === 'connections');
    assert.equal(limited?.daysToFull, 4);
  });

  it('suggests a matching runbook, else a plain hint', () => {
    const [disk] = forecastAll(diskSeries(14, 80, 1), { now: NOW });
    const runbook: Runbook = { id: 'clean-disk', title: 'Free disk space', triggers: ['disk full'], steps: [] };
    assert.deepEqual(suggestFix(disk!, [runbook]).runbook, { id: 'clean-disk', title: 'Free disk space' });
    assert.match(suggestFix(disk!, []).hint, new RegExp('rotate or compress logs'));
    assert.match(formatForecasts([disk!], [runbook]), new RegExp('/runbook run clean-disk --dry-run'));
  });

  it('explains an empty history', () => {
    assert.match(formatForecasts([]), new RegExp('No health history yet'));
  });
});

describe('history and alerts on disk', () => {
  it('keeps one reading per 30 minutes, owner-only, and reads it back', () => {
    const dir = tempDir();
    const history = new HealthHistory(dir);
    assert.equal(history.record({ at: NOW, memory: 10 }), true);
    assert.equal(history.record({ at: NOW + 60_000, memory: 11 }), false);
    assert.equal(history.record({ at: NOW + HISTORY_STEP_MS, memory: 12 }), true);
    if (process.platform !== 'win32') assert.equal(fs.statSync(historyPath(dir)).mode & 0o777, 0o600);
    assert.deepEqual(new HealthHistory(dir).all().map((s) => s.memory), [10, 12]);
  });

  it('alerts once per resource per day, across restarts', () => {
    const dir = tempDir();
    const forecasts = forecastAll(diskSeries(14, 80, 1), { now: NOW });
    const first = new ForecastAlerter(dir).select(forecasts, { withinDays: 14, now: NOW });
    assert.deepEqual(first.map((a) => a.resource), ['disk:/']);
    assert.match(first[0]!.text, new RegExp('will be full in about 6 days'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(forecastAlertsPath(dir)).mode & 0o777, 0o600);
    // Later the same day, and after a restart: nothing.
    assert.deepEqual(new ForecastAlerter(dir).select(forecasts, { withinDays: 14, now: NOW + 3_600_000 }), []);
    // The next day: once more.
    assert.equal(new ForecastAlerter(dir).select(forecasts, { withinDays: 14, now: NOW + DAY }).length, 1);
  });

  it('does not alert beyond the window', () => {
    const forecasts = forecastAll(diskSeries(14, 80, 1), { now: NOW });
    assert.deepEqual(new ForecastAlerter().select(forecasts, { withinDays: 3, now: NOW }), []);
  });

  it('counts established TCP connections from /proc/net/tcp, and none off Linux', async () => {
    const text = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1',
      '   1: 0100007F:1F90 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 2',
      '   2: 0100007F:1F90 0100007F:C351 01 00000000:00000000 00:00000000 00000000  1000        0 3',
    ].join(NL);
    assert.equal(countEstablished(text), 2);
    assert.equal(await establishedConnections('linux', async () => text), 4);
    assert.equal(await establishedConnections('darwin', async () => text), undefined);
  });
});
