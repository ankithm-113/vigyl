import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import { BuiltinHealth, BuiltinHealthConfigSchema, parseBuiltinHealthCommand } from './builtin-health';
import type { ForecastAlert } from './forecast';
import type { CommandRunner } from './log-analyzer';

const NL = String.fromCharCode(10);
const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-builtin-')));
  roots.push(dir);
  return dir;
}

describe('the commands', () => {
  it('parses each command and leaves everything else alone', () => {
    assert.deepEqual(parseBuiltinHealthCommand('/health'), { kind: 'health' });
    assert.deepEqual(parseBuiltinHealthCommand('/health@vigyl_bot'), { kind: 'health' });
    assert.deepEqual(parseBuiltinHealthCommand('/uptime'), { kind: 'uptime' });
    assert.deepEqual(parseBuiltinHealthCommand('/ports'), { kind: 'ports' });
    assert.deepEqual(parseBuiltinHealthCommand('/ports stop 4242'), { kind: 'ports_stop', pid: '4242' });
    assert.deepEqual(parseBuiltinHealthCommand('/ports baseline'), { kind: 'ports_baseline' });
    assert.deepEqual(parseBuiltinHealthCommand('/servicemap'), { kind: 'service_map' });
    assert.deepEqual(parseBuiltinHealthCommand('/forecast'), { kind: 'forecast' });
    assert.deepEqual(parseBuiltinHealthCommand('/logs search 500 errors from checkout in the last hour'), {
      kind: 'log_search',
      question: '500 errors from checkout in the last hour',
    });
    for (const text of ['/logs', '/logs abc123', 'health', 'show health', '/healthz', '/monitor status', '/health now']) {
      assert.equal(parseBuiltinHealthCommand(text), undefined, text);
    }
  });

  it('refuses to take the ports baseline from a chat', async () => {
    const health = new BuiltinHealth({ workspaceRoot: workspace(), config: BuiltinHealthConfigSchema.parse({}), services: [], analyzePaths: [], watchFiles: [] });
    const reply = await health.handle({ kind: 'ports_baseline' });
    assert.equal(reply.isError, true);
    assert.match(reply.text, new RegExp('vigyl ports baseline'));
  });

  it('answers /health from the snapshot without a shell', async () => {
    const calls: string[] = [];
    const runner: CommandRunner = async (file, args) => {
      calls.push(file + ' ' + args.join(' '));
      return { kind: 'ok', stdout: '' };
    };
    const health = new BuiltinHealth({
      workspaceRoot: workspace(),
      config: BuiltinHealthConfigSchema.parse({}),
      services: [],
      analyzePaths: [],
      watchFiles: [],
      runner,
      platform: 'darwin',
      snapshotDeps: { sleep: async () => undefined, cpuPercent: async () => 3, networkSampleMs: 0 },
    });
    const reply = await health.handle({ kind: 'health' });
    assert.equal(reply.isError, false);
    assert.match(reply.text, new RegExp('CPU +3.0%'));
    assert.ok(calls.every((c) => !c.includes(';') && !c.includes('|')));
  });

  it('turns a log search failure into an error reply, not a throw', async () => {
    const health = new BuiltinHealth({ workspaceRoot: workspace(), config: BuiltinHealthConfigSchema.parse({}), services: [], analyzePaths: [], watchFiles: [] });
    const reply = await health.handle({ kind: 'log_search', question: 'errors' });
    assert.equal(reply.isError, true);
  });
});

describe('fed by the health monitor', () => {
  it('records probes in the uptime ring and a reading in the history, then alerts once a day on a filling disk', async () => {
    const root = workspace();
    let now = Date.UTC(2026, 11, 1, 0, 0, 0);
    let percent = 70;
    const df = (): string => ['Filesystem 1024-blocks Used Available Capacity Mounted on', '/dev/sda1 1000 ' + percent * 10 + ' ' + (1000 - percent * 10) + ' ' + percent + '% /'].join(NL);
    const runner: CommandRunner = async (file) => (file === 'df' ? { kind: 'ok', stdout: df() } : { kind: 'missing' });
    const alerts: ForecastAlert[] = [];
    const health = new BuiltinHealth({
      workspaceRoot: root,
      config: BuiltinHealthConfigSchema.parse({}),
      services: [{ name: 'api', port: 8080 }],
      analyzePaths: [],
      watchFiles: [],
      runner,
      platform: 'darwin',
      now: () => now,
      runbooks: () => [],
      onForecastAlerts: (due) => alerts.push(...due),
    });
    health.onReading({ cpuPercent: 1, memoryPercent: 30, diskPercent: percent, at: now }, [{ name: 'api', up: true, detail: 'port 8080 open', latencyMs: 2 }]);
    assert.equal(health.uptime.samples('api').length, 1);
    assert.ok(fs.existsSync(path.join(root, '.vigyl', 'uptime.json')));

    // Fourteen days of readings, 2 points a day: 70 -> 98, full in a day.
    for (let i = 0; i <= 14 * 4; i++) {
      now = Date.UTC(2026, 11, 1) + i * 6 * 3_600_000;
      percent = 70 + i * 0.5;
      await health.recordHistory({ cpuPercent: 1, memoryPercent: 30, diskPercent: percent, at: now });
    }
    // Believed from day 3 (3 days of data, R² 1), full within 14 days from then on: one alert a day, days 3 to 14.
    assert.equal(alerts.filter((a) => a.resource === 'disk:/').length, 12);
    assert.match(alerts[0]!.text, new RegExp('will be full'));
    const text = health.forecastText();
    assert.match(text, new RegExp('Disk / will be full in about 1 day '));
    assert.equal(health.probes().get('api'), true);
  });

  it('does nothing when builtin_health.enabled is false', () => {
    const root = workspace();
    const health = new BuiltinHealth({ workspaceRoot: root, config: BuiltinHealthConfigSchema.parse({ enabled: false }), services: [], analyzePaths: [], watchFiles: [] });
    health.onReading({ cpuPercent: 1, memoryPercent: 1, at: Date.now() }, [{ name: 'x', up: true, detail: '' }]);
    assert.equal(fs.existsSync(path.join(root, '.vigyl', 'uptime.json')), false);
  });
});
