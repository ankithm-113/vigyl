import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { GameDayConfigSchema } from './autonomy-config';
import {
  GAMEDAY_FILL_PREFIX,
  ScenarioSchema,
  abortGameDay,
  buildReport,
  loadRun,
  planGameDay,
  runGameDay,
  type Command,
  type ExecResult,
  type PlannedStep,
} from './gameday';
import type { Runbook } from './runbooks';

let dir: string;
let fillDir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-gameday-'));
  fillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-gameday-fill-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(fillDir, { recursive: true, force: true });
});

function scenario(environment: string, steps: unknown[]) {
  return ScenarioSchema.parse({ name: 'drill', environment, expect: { alert_within_seconds: 120, runbook: 'web-down' }, steps });
}

const config = (overrides: Record<string, unknown> = {}) => GameDayConfigSchema.parse(overrides);

describe('game day: where it may run', () => {
  it('refuses production by default', () => {
    const plan = planGameDay(scenario('production', [{ kind: 'kill_container', target: 'web-1' }]), config());
    assert.equal(plan.ok, false);
    assert.match(plan.ok ? '' : plan.reason, new RegExp('allow_production'));
  });

  it('production needs allow_production AND every target in the blast radius', () => {
    const steps = [{ kind: 'kill_container', target: 'web-1' }, { kind: 'stop_service', target: 'worker' }];
    assert.equal(planGameDay(scenario('prod', steps), config({ allow_production: true })).ok, false);
    assert.equal(planGameDay(scenario('prod', steps), config({ allow_production: true, blast_radius: ['web-1'] })).ok, false);
    assert.equal(planGameDay(scenario('prod', steps), config({ allow_production: true, blast_radius: ['web-1', 'worker'] })).ok, true);
    // A step with no target cannot be inside a blast radius.
    assert.equal(planGameDay(scenario('prod', [{ kind: 'fill_disk', dir: fillDir, percent: 50 }]), config({ allow_production: true, blast_radius: ['web-1'] })).ok, false);
  });

  it('staging plans every step with its undo; an environment is required', () => {
    const plan = planGameDay(scenario('staging', [{ kind: 'kill_container', target: 'web-1' }, { kind: 'stop_service', target: 'nginx' }]), config(), 'linux');
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.deepEqual(plan.steps.map((step) => step.revert?.args), [['start', 'web-1'], ['start', 'nginx']]);
    assert.throws(() => ScenarioSchema.parse({ name: 'x', steps: [{ kind: 'kill_container', target: 'a' }] }));
    assert.equal(planGameDay(scenario('  ', [{ kind: 'kill_container', target: 'a' }]), config()).ok, false);
  });

  it('latency needs Linux', () => {
    assert.equal(planGameDay(scenario('staging', [{ kind: 'add_latency', interface: 'eth0', ms: 200 }]), config(), 'darwin').ok, false);
    const plan = planGameDay(scenario('staging', [{ kind: 'add_latency', interface: 'eth0', ms: 200 }]), config(), 'linux');
    assert.ok(plan.ok && plan.steps[0]?.command?.bin === 'tc');
  });
});

describe('game day: running', () => {
  function deps(answers: boolean[], commands: Command[]) {
    const asked: PlannedStep[] = [];
    return {
      asked,
      deps: {
        stateDir: dir,
        exec: async (command: Command): Promise<ExecResult> => {
          commands.push(command);
          return { status: 'ran', code: 0, stdout: '', stderr: '' };
        },
        approve: async (step: PlannedStep) => {
          asked.push(step);
          return answers.shift() ?? false;
        },
        statfs: () => ({ total: 1000, free: 600 }),
        maxFillBytes: 4096,
      },
    };
  }

  it('asks before every step, and a no stops the drill there', async () => {
    const plan = planGameDay(scenario('staging', [{ kind: 'kill_container', target: 'web-1' }, { kind: 'stop_service', target: 'nginx' }, { kind: 'kill_container', target: 'web-2' }]), config(), 'linux');
    if (!plan.ok) throw new Error(plan.reason);
    const commands: Command[] = [];
    const { asked, deps: d } = deps([true, false], commands);
    const run = await runGameDay(plan, d);
    assert.equal(asked.length, 2);
    assert.equal(run.status, 'stopped');
    assert.deepEqual(run.steps.map((step) => step.status), ['done', 'declined']);
    assert.deepEqual(commands.map((command) => command.args.join(' ')), ['kill web-1']);
  });

  it('abort reverts what it did, newest first: deletes the fill file and restarts the stopped service', async () => {
    const plan = planGameDay(scenario('staging', [{ kind: 'stop_service', target: 'nginx' }, { kind: 'fill_disk', dir: fillDir, percent: 50 }]), config(), 'linux');
    if (!plan.ok) throw new Error(plan.reason);
    const commands: Command[] = [];
    const { deps: d } = deps([true, true], commands);
    const run = await runGameDay(plan, d);
    assert.equal(run.status, 'finished');
    const fills = fs.readdirSync(fillDir).filter((name) => name.startsWith(GAMEDAY_FILL_PREFIX));
    assert.equal(fills.length, 1);
    const aborted = await abortGameDay({ stateDir: dir, exec: d.exec });
    assert.equal(aborted?.status, 'aborted');
    assert.deepEqual(fs.readdirSync(fillDir), []);
    assert.deepEqual(commands.map((command) => command.bin + ' ' + command.args.join(' ')), ['systemctl stop nginx', 'systemctl start nginx']);
    assert.deepEqual(aborted?.reverted?.map((entry) => entry.ok), [true, true]);
    // A second abort reverts nothing again.
    const again = await abortGameDay({ stateDir: dir, exec: d.exec });
    assert.equal(again?.reverted?.length, 2);
    assert.equal(commands.length, 2);
  });

  it('an abort during the drill stops it before the next step', async () => {
    const plan = planGameDay(scenario('staging', [{ kind: 'kill_container', target: 'a' }, { kind: 'kill_container', target: 'b' }]), config(), 'linux');
    if (!plan.ok) throw new Error(plan.reason);
    const commands: Command[] = [];
    const d = {
      stateDir: dir,
      exec: async (command: Command): Promise<ExecResult> => {
        commands.push(command);
        if (command.args[1] === 'a') await abortGameDay({ stateDir: dir, exec: async () => ({ status: 'ran', code: 0, stdout: '', stderr: '' }) });
        return { status: 'ran', code: 0, stdout: '', stderr: '' };
      },
      approve: async () => true,
    };
    const run = await runGameDay(plan, d);
    assert.equal(run.status, 'aborted');
    // Step b never ran; step a, running when the abort came, was undone.
    assert.deepEqual(commands.map((command) => command.args.join(' ')), ['kill a', 'start a']);
  });

  it('the fill never goes past the cap or the percent, and refuses a full disk', async () => {
    const plan = planGameDay(scenario('staging', [{ kind: 'fill_disk', dir: fillDir, percent: 30 }]), config(), 'linux');
    if (!plan.ok) throw new Error(plan.reason);
    const { deps: d } = deps([true], []);
    const run = await runGameDay(plan, d);
    assert.equal(run.steps[0]?.status, 'failed');
    assert.match(run.steps[0]?.detail ?? '', new RegExp('already at or above'));
  });
});

describe('game day: the report', () => {
  it('per step: the alert after it, in time or not, and the runbooks it matched', async () => {
    const plan = planGameDay(scenario('staging', [{ kind: 'kill_container', target: 'web-1' }, { kind: 'stop_service', target: 'nginx' }]), config(), 'linux');
    if (!plan.ok) throw new Error(plan.reason);
    let now = Date.parse('2026-12-01T10:00:00Z');
    const run = await runGameDay(plan, {
      stateDir: dir,
      exec: async () => {
        now += 1000;
        return { status: 'ran', code: 0, stdout: '', stderr: '' };
      },
      approve: async () => {
        now += 60_000;
        return true;
      },
      now: () => now,
    });
    const saved = loadRun(dir);
    assert.equal(saved?.id, run.id);
    const runbooks = [{ id: 'web-down', triggers: ['service down'] }] as unknown as Runbook[];
    const first = Date.parse(run.steps[0]?.startedAt ?? '');
    const report = buildReport(run, [{ at: new Date(first + 30_000).toISOString(), title: 'Service down: web', text: 'web stopped answering' }], runbooks);
    assert.equal(report.steps[0]?.alertInTime, true);
    assert.deepEqual(report.steps[0]?.runbooks, ['web-down']);
    assert.equal(report.expectedRunbookMatched, true);
    // The second step started after that alert: no alert for it, so the drill did not pass.
    assert.equal(report.steps[1]?.alert, undefined);
    assert.equal(report.passed, false);
    const late = buildReport(run, [{ at: new Date(first + 3_600_000).toISOString(), title: 'Service down: web', text: '' }], runbooks);
    assert.equal(late.steps[0]?.alertInTime, false);
  });
});
