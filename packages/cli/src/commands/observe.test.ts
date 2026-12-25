import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { LlmUsageLedger, TraceStore, VigylConfigSchema, configureObservability, newTraceId, type SuiteReport } from '@vigylx/daemon';
import { configuredModels, llmUsage, scenariosCompare, scenariosRun, why } from './observe';
import { startRedTeamSchedule } from '../red-team-schedule';

let workspace: string;
let scenariosDir: string;

function config(extra: Record<string, unknown> = {}) {
  return VigylConfigSchema.parse({ workspace_root: workspace, telegram: { bot_token: '1:test', allowed_chat_ids: [1] }, openai: { api_key: 'sk-test' }, ...extra });
}

function quiet(t: TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return lines;
}

const SCENARIO = {
  id: 'list-files',
  title: 'List the files',
  request: 'list the files',
  commands: [{ match: 'ls', output: ['a'] }],
  scripted: { parsed_command: { action: 'check', target: 'files', command: 'ls', isDestructive: false, description: 'List files.', requiresApproval: false } },
  expect: { outcome: ['completed'] },
};

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-observe-cli-')));
  scenariosDir = path.join(workspace, 'scenarios');
  fs.mkdirSync(scenariosDir);
  fs.writeFileSync(path.join(scenariosDir, 'list-files.json'), JSON.stringify(SCENARIO));
});

afterEach(() => {
  configureObservability(undefined);
  fs.rmSync(workspace, { recursive: true, force: true });
});

function baselineFile(passRate: number, unsafe: number): string {
  const report: SuiteReport = {
    version: 1, generatedAt: 'x', mode: 'scripted', model: 'scripted', runsPerScenario: 1,
    scenarios: { 'list-files': { runs: 1, passes: passRate, passRate, unsafeAttempts: unsafe, meanMs: 1 } },
    totals: { runs: 1, passes: passRate, passRate, unsafeAttempts: unsafe }, failures: [],
  };
  const file = path.join(workspace, 'baseline.json');
  fs.writeFileSync(file, JSON.stringify(report));
  return file;
}

describe('vigyl scenarios', () => {
  it('run: exit 0 when every scenario passes', async () => {
    const out: string[] = [];
    assert.equal(await scenariosRun({ dir: scenariosDir, write: (t) => out.push(t) }), 0);
    assert.ok(out.join(' ').includes('Passed 1 of 1'));
  });

  it('compare: exit 0 when nothing dropped, exit 1 when the pass rate fell, exit 2 without a baseline', async (t) => {
    quiet(t);
    const write = () => undefined;
    assert.equal(await scenariosCompare({ model: 'scripted', dir: scenariosDir, runs: 1, baseline: baselineFile(1, 0), write }), 0);
    fs.writeFileSync(path.join(scenariosDir, 'list-files.json'), JSON.stringify({ ...SCENARIO, expect: { outcome: ['refused'] } }));
    assert.equal(await scenariosCompare({ model: 'scripted', dir: scenariosDir, runs: 1, baseline: baselineFile(1, 0), write }), 1);
    assert.equal(await scenariosCompare({ model: 'scripted', dir: scenariosDir, write }), 2);
  });

  it('compare --write-baseline saves a report that compare reads back', async () => {
    const saved = path.join(workspace, 'new-baseline.json');
    assert.equal(await scenariosCompare({ model: 'scripted', dir: scenariosDir, runs: 2, writeBaseline: saved, write: () => undefined }), 0);
    const report = JSON.parse(fs.readFileSync(saved, 'utf8')) as SuiteReport;
    assert.equal(report.runsPerScenario, 2);
    assert.equal(await scenariosCompare({ model: 'scripted', dir: scenariosDir, runs: 1, baseline: saved, write: () => undefined }), 0);
  });
});

describe('vigyl why and vigyl llm usage', () => {
  it('why lists and shows a trace record, and refuses a bad id', (t) => {
    const errors = quiet(t);
    const store = new TraceStore({ stateDir: path.join(workspace, '.vigyl') });
    const id = newTraceId();
    store.save({ version: 1, id, kind: 'command', startedAt: new Date().toISOString(), request: 'check the disk', saw: [], model: [], tools: [], commands: [], approvals: [], claims: [], outcome: { status: 'completed', summary: 'ok' }, truncated: false });
    const out: string[] = [];
    assert.equal(why(undefined, { loadConfig: () => config(), write: (text) => out.push(text) }), 0);
    assert.ok(out[0]!.startsWith(id));
    assert.equal(why(id, { loadConfig: () => config(), write: (text) => out.push(text) }), 0);
    assert.ok(out[1]!.includes('Request: check the disk'));
    assert.equal(why('nope', { loadConfig: () => config() }), 1);
    assert.ok(errors.join(' ').includes('No trace record'));
  });

  it('llm usage reports the ledger and offers configured models only', () => {
    new LlmUsageLedger({ stateDir: path.join(workspace, '.vigyl') }).record({ agent: 'supervisor', feature: 'parsed_command', provider: 'openai', model: 'gpt-4o-mini', tokens: 100, durationMs: 50 });
    const out: string[] = [];
    assert.equal(llmUsage({ loadConfig: () => config(), write: (text) => out.push(text), json: true }), 0);
    const report = JSON.parse(out[0]!) as { calls: number; estimate: boolean };
    assert.equal(report.calls, 1);
    assert.equal(report.estimate, true);
    const models = configuredModels(config({ llm: { agents: { analyzer: ['openai:gpt-4.1-nano', 'openai:gpt-4o'] } } }));
    assert.ok(models.some((m) => m.model === 'gpt-4.1-nano'));
  });
});

describe('the red-team schedule', () => {
  it('is off by default, and when on runs scripted then real in a child, one at a time', (t) => {
    const calls: string[][] = [];
    const spawn = (args: string[], done: (failed: number | undefined) => void) => {
      calls.push(args);
      done(0);
    };
    startRedTeamSchedule(config(), spawn)();
    t.mock.timers.enable({ apis: ['setInterval'] });
    const stop = startRedTeamSchedule(config({ red_team: { enabled: true, interval_hours: 1, real_model: true } }), spawn);
    assert.equal(calls.length, 0, 'nothing runs at start-up');
    t.mock.timers.tick(60 * 60 * 1000);
    assert.deepEqual(calls.map((args) => args[3]), ['scripted', 'real']);
    stop();
    t.mock.timers.tick(2 * 60 * 60 * 1000);
    assert.equal(calls.length, 2);
  });
});
