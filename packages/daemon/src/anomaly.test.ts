import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AnomalyDetector, BASELINES_FILENAME, RELEARN_AFTER, spreadFloor } from './anomaly';
import { HealthMonitor, anomalySamples } from './health';
import { VigylConfigSchema } from './config';

let stateDir: string;
let clock: number;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-anomaly-'));
  clock = Date.parse('2026-12-24T10:00:00Z');
});
afterEach(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function detector(settings: Record<string, number | boolean> = {}): AnomalyDetector {
  return new AnomalyDetector({ stateDir, settings: { enabled: true, ...settings }, now: () => clock });
}

/** A steady metric with a little deterministic wobble around `level`. */
function feedSteady(d: AnomalyDetector, metric: string, count: number, level = 40, wobble = 1): void {
  for (let i = 0; i < count; i++) {
    assert.equal(d.observe(metric, level + (i % 2 === 0 ? wobble : -wobble)), undefined);
  }
}

describe('anomaly detection', () => {
  it('is off by default in the config', () => {
    const config = VigylConfigSchema.parse({
      workspace_root: stateDir,
      telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
      openai: { api_key: 'sk-test' },
    });
    assert.equal(config.monitor.anomaly.enabled, false);
    assert.deepEqual(
      { ...config.monitor.anomaly },
      { enabled: false, window_samples: 100, min_samples: 20, warn_sigma: 3, critical_sigma: 4, consecutive: 2, cooldown_minutes: 30 },
    );
  });

  it('refuses a critical threshold below the warning one', () => {
    assert.throws(() =>
      VigylConfigSchema.parse({
        workspace_root: stateDir,
        telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
        openai: { api_key: 'sk-test' },
        monitor: { anomaly: { warn_sigma: 5, critical_sigma: 4 } },
      }),
    );
  });

  it('never alerts on a constant metric, however long it runs', () => {
    const d = detector();
    for (let i = 0; i < 500; i++) assert.equal(d.observe('disk', 55), undefined);
    assert.equal(d.baseline('disk')?.stddev, 0);
  });

  it('a tiny wobble on a flat metric stays under the floor', () => {
    const d = detector();
    feedSteady(d, 'memory', 60, 50, 0.01);
    // 0.5 points above a spread of 0.01 would be 50 sigma without the floor.
    assert.equal(d.observe('memory', 50.5), undefined);
    assert.equal(d.observe('memory', 50.5), undefined);
    assert.equal(spreadFloor('memory', 50), 1);
    assert.equal(spreadFloor('service:api', 2000), 20);
  });

  it('judges nothing before min_samples', () => {
    const d = detector();
    feedSteady(d, 'cpu', 19);
    assert.equal(d.observe('cpu', 99), undefined);
    assert.equal(d.observe('cpu', 99), undefined);
  });

  it('a spike alerts once, on the second reading in a row', () => {
    const d = detector();
    feedSteady(d, 'cpu', 30);
    assert.equal(d.observe('cpu', 95), undefined, 'one high reading is noise');
    const alert = d.observe('cpu', 95);
    assert.ok(alert);
    assert.equal(alert.metric, 'cpu');
    assert.equal(alert.severity, 'critical');
    assert.ok(alert.sigma >= 4);
    assert.match(alert.message, /CPU anomaly [(]critical[)]: 95%/);
    assert.equal(d.observe('cpu', 95), undefined, 'and not again inside the cooldown');
  });

  it('one high reading followed by a normal one never alerts', () => {
    const d = detector();
    feedSteady(d, 'cpu', 30);
    assert.equal(d.observe('cpu', 95), undefined);
    assert.equal(d.observe('cpu', 40), undefined);
    assert.equal(d.observe('cpu', 95), undefined);
    assert.equal(d.observe('cpu', 40), undefined);
  });

  it('warns between warn_sigma and critical_sigma', () => {
    const d = detector();
    feedSteady(d, 'cpu', 30, 40, 2);
    // spread 2: 47 is 3.5 sigma above 40.
    d.observe('cpu', 47);
    assert.equal(d.observe('cpu', 47)?.severity, 'warning');
  });

  it('a drop is not an anomaly', () => {
    const d = detector();
    feedSteady(d, 'cpu', 30, 60);
    assert.equal(d.observe('cpu', 1), undefined);
    assert.equal(d.observe('cpu', 1), undefined);
  });

  it('at most one alert per metric per cooldown, then again after it', () => {
    const d = detector();
    feedSteady(d, 'service:api', 30, 100, 2);
    d.observe('service:api', 400);
    assert.ok(d.observe('service:api', 400));
    clock += 29 * 60_000;
    assert.equal(d.observe('service:api', 401), undefined);
    // Back to normal, then a new spike still inside the 30 minutes: quiet.
    d.observe('service:api', 100);
    d.observe('service:api', 400);
    assert.equal(d.observe('service:api', 400), undefined);
    clock += 2 * 60_000;
    d.observe('service:api', 100);
    d.observe('service:api', 400);
    assert.ok(d.observe('service:api', 400));
  });

  it('metrics cool down independently', () => {
    const d = detector();
    feedSteady(d, 'cpu', 30);
    feedSteady(d, 'memory', 30);
    d.observe('cpu', 95);
    assert.ok(d.observe('cpu', 95));
    d.observe('memory', 95);
    assert.ok(d.observe('memory', 95));
  });

  it('learns a lasting new level instead of alerting on it forever', () => {
    const d = detector();
    feedSteady(d, 'memory', 30, 40);
    let alerts = 0;
    for (let i = 0; i < RELEARN_AFTER * 12; i++) {
      if (d.observe('memory', 70) !== undefined) alerts += 1;
      clock += 60_000;
    }
    assert.equal(alerts, 1);
    assert.ok((d.baseline('memory')?.mean ?? 0) > 60);
  });

  it('saves baselines.json 0600 and picks up where it left off, cooldown included', () => {
    const d = detector();
    feedSteady(d, 'cpu', 30);
    d.observe('cpu', 95);
    assert.ok(d.observe('cpu', 95));
    d.save();
    const file = path.join(stateDir, BASELINES_FILENAME);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    const again = detector();
    assert.equal(again.baseline('cpu')?.samples, 30);
    assert.equal(again.observe('cpu', 95), undefined, 'cooldown survives a restart');
  });

  it('ignores a corrupt baselines.json and starts learning again', () => {
    fs.writeFileSync(path.join(stateDir, BASELINES_FILENAME), '{"version":1,"metrics":{"cpu":{"samples":"no"}}}');
    const d = detector();
    assert.equal(d.baseline('cpu'), undefined);
    feedSteady(d, 'cpu', 25);
  });

  it('feeds cpu, memory, disk and answering services latency only', () => {
    const samples = anomalySamples({ cpuPercent: 1, memoryPercent: 2, diskPercent: 3, at: 0 }, [
      { name: 'api', up: true, detail: 'HTTP 200', latencyMs: 12 },
      { name: 'down', up: false, detail: 'timed out' },
    ]);
    assert.deepEqual(samples.map((s) => s.metric), ['cpu', 'memory', 'disk', 'service:api']);
  });

  it('the health monitor sends anomaly alerts through the existing delivery', async () => {
    const sent: string[][] = [];
    const d = detector({ min_samples: 5 });
    // A memory baseline far below anything a real machine reads, so the next real reading is a spike.
    for (let i = 0; i < 5; i++) d.observe('memory', 0.001);
    const monitor = new HealthMonitor({
      workspaceRoot: stateDir,
      intervalSeconds: 60,
      cooldownSeconds: 3600,
      thresholds: { cpuPercent: 100, memoryPercent: 100, diskPercent: 100 },
      notify: (_chats, alerts) => sent.push(alerts.map((a) => a.metric)),
      anomalyDetector: d,
    });
    monitor.subscribe(1);
    await monitor.runCheck();
    const second = await monitor.runCheck();
    assert.ok(second.some((alert) => alert.metric === 'anomaly:memory'), JSON.stringify(second));
    assert.ok(sent.flat().includes('anomaly:memory'));
    monitor.stop();
  });

  it('the health monitor builds no detector while monitor.anomaly is off', async () => {
    const monitor = new HealthMonitor({
      workspaceRoot: stateDir,
      intervalSeconds: 60,
      cooldownSeconds: 3600,
      thresholds: { cpuPercent: 100, memoryPercent: 100, diskPercent: 100 },
      notify: () => undefined,
      anomaly: { enabled: false, window_samples: 100, min_samples: 20, warn_sigma: 3, critical_sigma: 4, consecutive: 2, cooldown_minutes: 30 },
      stateDir,
    });
    await monitor.runCheck();
    monitor.stop();
    assert.equal(fs.existsSync(path.join(stateDir, BASELINES_FILENAME)), false);
  });
});
