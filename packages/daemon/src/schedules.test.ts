/**
 * Schedules: the cron parser and next-run times (DST, last day of the month),
 * the natural-language parse with a fake model and its confirmation, the
 * no-destructive rule at add and at run, a write waiting for approval and
 * expiring, and the missed-run grace window.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { z } from 'zod/v4';
import type { CommandResult } from './daemon';
import type { LlmProvider, StructuredRequest } from './llm';
import { SecurityLayer } from './security';
import type { AuditInput } from './audit-log';
import {
  Scheduler,
  addSchedule,
  checkScheduleDefinition,
  decideDue,
  deleteSchedule,
  localToInstant,
  nextRun,
  parseCron,
  parseScheduleCommand,
  readSchedules,
  requestRisk,
  schedulesPath,
  writeSchedules,
  type AutomationNotice,
  type CronExpression,
  type Schedule,
  type ScheduleSpec,
} from './schedules';

const MINUTE = 60_000;
let workspace = '';
let stateDir = '';
let security: SecurityLayer;

beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'vigyl-sched-')));
  stateDir = path.join(workspace, '.vigyl');
  security = new SecurityLayer(workspace);
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function cron(text: string): CronExpression {
  const parsed = parseCron(text);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  return parsed.cron;
}

function iso(ms: number | undefined): string {
  assert.ok(ms !== undefined);
  return new Date(ms).toISOString();
}

const at = (text: string): number => Date.parse(text);

describe('parseCron', () => {
  it('reads ranges, lists, steps and names', () => {
    const c = cron('*/15 8-10,18 1,15 jan-mar mon-fri');
    assert.deepEqual(c.minutes, [0, 15, 30, 45]);
    assert.deepEqual(c.hours, [8, 9, 10, 18]);
    assert.deepEqual([...c.days].sort((a, b) => a - b), [1, 15]);
    assert.deepEqual([...c.months].sort((a, b) => a - b), [1, 2, 3]);
    assert.deepEqual([...c.weekdays].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
    assert.deepEqual(cron('5/20 * * * *').minutes, [5, 25, 45]);
    assert.deepEqual([...cron('0 0 * * 7').weekdays], [0], '7 is Sunday');
    assert.deepEqual([...cron('0 0 * * SUN,Sat').weekdays].sort(), [0, 6]);
  });

  it('refuses what it does not understand, with a reason', () => {
    for (const bad of ['', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '5-1 * * * *', '*/0 * * * *', 'a * * * *', '1,,2 * * * *', '* * * * funday', '1-2-3 * * * *']) {
      const parsed = parseCron(bad);
      assert.equal(parsed.ok, false, bad);
      if (!parsed.ok) assert.ok(parsed.error.length > 5);
    }
  });
});

describe('nextRun', () => {
  it('weekday mornings in Asia/Kolkata skip the weekend', () => {
    // Friday 2026-12-25 08:30 IST, just after the 08:00 run.
    const next = nextRun(cron('0 8 * * 1-5'), 'Asia/Kolkata', at('2026-12-25T03:00:00Z'));
    assert.equal(iso(next), '2026-12-28T02:30:00.000Z', 'Monday 08:00 IST');
  });

  it('is strictly after the given time', () => {
    const c = cron('0 8 * * *');
    assert.equal(iso(nextRun(c, 'UTC', at('2026-06-01T08:00:00Z'))), '2026-06-02T08:00:00.000Z');
    assert.equal(iso(nextRun(c, 'UTC', at('2026-06-01T07:59:30Z'))), '2026-06-01T08:00:00.000Z');
  });

  it('spring forward: a time in the gap runs once, just after the jump', () => {
    // New York, 2026-03-08: 02:00 EST jumps to 03:00 EDT. 02:30 does not exist that day.
    const c = cron('30 2 * * *');
    const first = nextRun(c, 'America/New_York', at('2026-03-07T12:00:00Z'));
    assert.equal(iso(first), '2026-03-08T07:30:00.000Z', '03:30 EDT');
    assert.equal(iso(nextRun(c, 'America/New_York', first as number)), '2026-03-09T06:30:00.000Z', 'then 02:30 EDT as normal');
    // A job at 02:30 and 03:30 runs once at 03:30 that day, not twice.
    const both = cron('30 2,3 * * *');
    const one = nextRun(both, 'America/New_York', at('2026-03-08T06:00:00Z'));
    assert.equal(iso(one), '2026-03-08T07:30:00.000Z');
    assert.equal(iso(nextRun(both, 'America/New_York', one as number)), '2026-03-09T06:30:00.000Z');
  });

  it('fall back: a time that happens twice runs once, at the first', () => {
    // New York, 2026-11-01: 02:00 EDT falls back to 01:00 EST, so 01:30 happens twice.
    const c = cron('30 1 * * *');
    const first = nextRun(c, 'America/New_York', at('2026-10-31T12:00:00Z'));
    assert.equal(iso(first), '2026-11-01T05:30:00.000Z', '01:30 EDT');
    assert.equal(iso(nextRun(c, 'America/New_York', first as number)), '2026-11-02T06:30:00.000Z', 'not 01:30 EST the same night');
    assert.equal(localToInstant(2026, 11, 1, 1, 30, 'America/New_York'), at('2026-11-01T05:30:00Z'));
  });

  it('the last day of the month, and the 31st only in months that have one', () => {
    const last = cron('0 0 L * *');
    assert.equal(iso(nextRun(last, 'UTC', at('2027-02-10T00:00:00Z'))), '2027-02-28T00:00:00.000Z');
    assert.equal(iso(nextRun(last, 'UTC', at('2028-02-10T00:00:00Z'))), '2028-02-29T00:00:00.000Z', 'leap year');
    assert.equal(iso(nextRun(last, 'UTC', at('2026-04-30T00:00:00Z'))), '2026-05-31T00:00:00.000Z');
    assert.equal(iso(nextRun(cron('0 0 31 * *'), 'UTC', at('2026-04-01T00:00:00Z'))), '2026-05-31T00:00:00.000Z', 'April has no 31st');
    assert.equal(iso(nextRun(cron('0 12 29 2 *'), 'UTC', at('2026-03-01T00:00:00Z'))), '2028-02-29T12:00:00.000Z');
  });

  it('day of month and day of week together means either', () => {
    // The 13th, or any Friday.
    const c = cron('0 9 13 * 5');
    assert.equal(iso(nextRun(c, 'UTC', at('2026-11-10T00:00:00Z'))), '2026-11-13T09:00:00.000Z');
    assert.equal(iso(nextRun(c, 'UTC', at('2026-11-14T00:00:00Z'))), '2026-11-20T09:00:00.000Z', 'a Friday');
  });
});

describe('decideDue: missed runs', () => {
  const c = cron('0 8 * * *');
  it('runs a missed time within the grace window once', () => {
    const due = decideDue(c, 'UTC', at('2026-06-01T07:00:00Z'), at('2026-06-01T08:06:00Z'), 10 * MINUTE);
    assert.equal(due.run, true);
    assert.equal(due.skippedAt, undefined);
  });
  it('skips (and reports) a missed time older than the grace window', () => {
    const due = decideDue(c, 'UTC', at('2026-06-01T07:00:00Z'), at('2026-06-01T09:00:00Z'), 10 * MINUTE);
    assert.equal(due.run, false);
    assert.equal(iso(due.skippedAt), '2026-06-01T08:00:00.000Z');
  });
  it('a week down runs at most once, and only if the latest time is within grace', () => {
    const due = decideDue(c, 'UTC', at('2026-06-01T09:00:00Z'), at('2026-06-08T08:02:00Z'), 10 * MINUTE);
    assert.equal(due.run, true);
    assert.equal(iso(due.at), '2026-06-08T08:00:00.000Z');
    assert.equal(iso(due.skippedAt), '2026-06-02T08:00:00.000Z');
  });
  it('nothing due before the time', () => {
    assert.equal(decideDue(c, 'UTC', at('2026-06-01T07:00:00Z'), at('2026-06-01T07:59:00Z'), 10 * MINUTE).run, false);
  });
});

describe('the no-destructive rule at definition time', () => {
  it('refuses destructive requests and slash commands, never saving them', () => {
    for (const request of ['delete the old backups', 'rm -rf build', 'kill the stuck worker', 'drop the staging database', '/runbook run pg-pool', 'clean up docker images']) {
      const added = addSchedule(stateDir, { cron: '0 2 * * *', tz: 'UTC', intent: 'x', request }, { createdBy: 'cli' }, { security });
      assert.equal(added.ok, false, request);
    }
    assert.equal(readSchedules(stateDir).length, 0);
    const destructive = checkScheduleDefinition({ cron: '0 2 * * *', tz: 'UTC', intent: 'x', request: 'delete the old backups' }, { security });
    assert.ok(!destructive.ok && destructive.destructive);
  });

  it('the model can only raise the risk', () => {
    const def = { cron: '0 2 * * *', tz: 'UTC', intent: 'x', request: 'tidy the release notes' };
    assert.equal(checkScheduleDefinition(def, { security }, 'destructive').ok, false);
    assert.equal(checkScheduleDefinition(def, { security }, 'read').ok, true);
    assert.equal(requestRisk('summarize overnight errors', { security }).risk, 'write');
  });

  it('refuses a bad cron or time zone', () => {
    assert.equal(checkScheduleDefinition({ cron: '0 25 * * *', tz: 'UTC', intent: 'x', request: 'uptime' }, { security }).ok, false);
    assert.equal(checkScheduleDefinition({ cron: '0 2 * * *', tz: 'Mars/Olympus', intent: 'x', request: 'uptime' }, { security }).ok, false);
  });

  it("saves 0600 with createdBy and riskCeiling write; delete is the creator's", () => {
    const added = addSchedule(stateDir, { cron: '0 8 * * 1-5', tz: 'Asia/Kolkata', intent: 'errors', request: 'summarize overnight errors' }, { createdBy: '42', owner: 42 }, { security });
    assert.ok(added.ok);
    if (!added.ok) return;
    assert.equal(added.schedule.riskCeiling, 'write');
    assert.equal(added.schedule.createdBy, '42');
    if (process.platform !== 'win32') assert.equal(fs.statSync(schedulesPath(stateDir)).mode & 0o777, 0o600);
    assert.equal(deleteSchedule(stateDir, added.schedule.id, 7), 'not_yours');
    assert.equal(deleteSchedule(stateDir, added.schedule.id, 42), 'deleted');
    assert.equal(deleteSchedule(stateDir, added.schedule.id, 42), 'unknown');
  });
});

describe('parseScheduleCommand', () => {
  it('reads the forms', () => {
    assert.deepEqual(parseScheduleCommand('/schedules'), { action: 'list' });
    assert.deepEqual(parseScheduleCommand('/schedule delete s-0123abcd'), { action: 'delete', id: 's-0123abcd' });
    assert.equal(parseScheduleCommand('/schedule delete nope')?.action, 'usage');
    assert.equal(parseScheduleCommand('/schedule')?.action, 'usage');
    assert.deepEqual(parseScheduleCommand('/schedule every day at 9 check disk'), { action: 'add', text: 'every day at 9 check disk' });
    assert.equal(parseScheduleCommand('/scheduled thing'), undefined);
    assert.equal(parseScheduleCommand('check disk'), undefined);
  });
});

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

function fakeLlm(spec: ScheduleSpec): { llm: LlmProvider; calls: Array<StructuredRequest<z.ZodType>> } {
  const calls: Array<StructuredRequest<z.ZodType>> = [];
  return {
    calls,
    llm: {
      name: 'openai',
      model: 'fake',
      async structured(req) {
        calls.push(req as unknown as StructuredRequest<z.ZodType>);
        return { parsed: spec as never, stopReason: 'stop', totalTokens: 1 };
      },
    },
  };
}

interface Harness {
  scheduler: Scheduler;
  notices: AutomationNotice[];
  audits: AuditInput[];
  runs: Array<{ request: string; owner: unknown }>;
  denied: string[];
  clock: { now: number };
}

function harness(answer: (request: string) => CommandResult, llm?: LlmProvider, now = at('2026-06-01T07:00:00Z')): Harness {
  const h: Harness = { notices: [], audits: [], runs: [], denied: [], clock: { now }, scheduler: undefined as unknown as Scheduler };
  h.scheduler = new Scheduler({
    stateDir,
    ...(llm === undefined ? {} : { llm }),
    defaultTz: 'Asia/Kolkata',
    graceMs: 10 * MINUTE,
    approvalTimeoutSeconds: 300,
    security,
    run: async (request, owner) => {
      h.runs.push({ request, owner });
      return answer(request);
    },
    deny: (id) => h.denied.push(id),
    notify: (notice) => h.notices.push(notice),
    audit: (input) => h.audits.push(input),
    now: () => h.clock.now,
  });
  return h;
}

const done = (output: string): CommandResult => ({ status: 'completed', command: 'grep -c ERROR app.log', description: 'count', attempts: 1, exitCode: 0, output, patches: [] });

describe('/schedule with a model', () => {
  it('shows what it understood as a one-tap approval and saves only on the yes', async () => {
    const { llm, calls } = fakeLlm({ cron: '0 8 * * 1-5', tz: '', intent: 'overnight errors', request: 'summarize overnight errors', risk: 'read', understood: true });
    const h = harness(() => done('3 errors'), llm);
    const result = await h.scheduler.handle({ action: 'add', text: 'every weekday at 8am summarize overnight errors' }, { owner: 42 });
    assert.equal(result.status, 'approval_required');
    if (result.status !== 'approval_required') return;
    assert.ok(result.description.startsWith('Schedule this? 0 8 * * 1-5 Asia/Kolkata: overnight errors'), result.description);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.schemaName, 'schedule_spec');
    assert.equal(readSchedules(stateDir).length, 0, 'nothing saved before the yes');

    assert.equal(h.scheduler.drafts.claim(result.approvalId, 7).ok, false, 'another chat cannot confirm it');
    const claim = h.scheduler.drafts.claim(result.approvalId, 42);
    assert.ok(claim.ok);
    if (!claim.ok) return;
    const saved = h.scheduler.confirm(claim.approval);
    assert.equal(saved.status, 'tool_result');
    const [schedule] = readSchedules(stateDir);
    assert.equal(schedule?.request, 'summarize overnight errors');
    assert.equal(schedule?.tz, 'Asia/Kolkata');
    assert.equal(schedule?.owner, 42);
    assert.equal(schedule?.riskCeiling, 'write');
  });

  it('a denied confirmation saves nothing', async () => {
    const { llm } = fakeLlm({ cron: '0 8 * * *', tz: 'UTC', intent: 'disk', request: 'show disk usage', risk: 'read', understood: true });
    const h = harness(() => done(''), llm);
    const result = await h.scheduler.handle({ action: 'add', text: 'every day at 8 show disk usage' }, { owner: 42 });
    assert.equal(result.status, 'approval_required');
    if (result.status !== 'approval_required') return;
    assert.equal(h.scheduler.denyDraft(result.approvalId, 42), true);
    assert.equal(readSchedules(stateDir).length, 0);
  });

  it('refuses a destructive schedule before asking, whatever the words', async () => {
    const { llm } = fakeLlm({ cron: '0 2 * * *', tz: 'UTC', intent: 'tidy', request: 'tidy the tmp folder', risk: 'destructive', understood: true });
    const h = harness(() => done(''), llm);
    const result = await h.scheduler.handle({ action: 'add', text: 'every night tidy the tmp folder' }, { owner: 42 });
    assert.equal(result.status, 'rejected');
    assert.equal(h.scheduler.drafts.size, 0);
    assert.ok(h.audits.some((entry) => entry.type === 'schedule' && entry.outcome === 'denied'));
  });

  it('says so when the text is not a schedule', async () => {
    const { llm } = fakeLlm({ cron: '', tz: '', intent: '', request: '', risk: 'read', understood: false });
    const h = harness(() => done(''), llm);
    assert.equal((await h.scheduler.handle({ action: 'add', text: 'hello' }, {})).status, 'rejected');
  });
});

function seed(overrides: Partial<Schedule> = {}): Schedule {
  const schedule: Schedule = {
    id: 's-0000abcd',
    cron: '0 8 * * *',
    tz: 'UTC',
    intent: 'errors',
    request: 'summarize overnight errors',
    createdBy: '42',
    owner: 42,
    riskCeiling: 'write',
    createdAt: at('2026-05-01T00:00:00Z'),
    enabled: true,
    lastTickAt: at('2026-06-01T07:00:00Z'),
    ...overrides,
  };
  writeSchedules(stateDir, [schedule]);
  return schedule;
}

describe('running schedules', () => {
  it('runs a due schedule as its creator and reports', async () => {
    seed();
    const h = harness(() => done('3 errors'));
    h.clock.now = at('2026-06-01T08:00:20Z');
    assert.equal(await h.scheduler.tick(), 1);
    assert.deepEqual(h.runs, [{ request: 'summarize overnight errors', owner: 42 }]);
    assert.equal(readSchedules(stateDir)[0]?.lastRun?.status, 'ok');
    assert.equal(h.notices[0]?.owner, 42);
    h.clock.now = at('2026-06-01T08:00:50Z');
    assert.equal(await h.scheduler.tick(), 0, 'not twice for one time');
  });

  it('refuses at run time a destructive request edited into the file by hand', async () => {
    seed({ request: 'delete every log older than a day' });
    const h = harness(() => done(''));
    h.clock.now = at('2026-06-01T08:00:20Z');
    await h.scheduler.tick();
    assert.equal(h.runs.length, 0, 'never reached handleCommand');
    assert.equal(readSchedules(stateDir)[0]?.lastRun?.status, 'refused');
    assert.ok(h.notices.some((notice) => notice.text.includes('Refused')));
  });

  it('denies, never forwards, an approval the daemon marks destructive', async () => {
    seed();
    const approval: CommandResult = { status: 'approval_required', approvalId: 'a-1', command: 'rm -rf logs', description: 'remove logs', isDestructive: true, expiresAt: at('2026-06-01T08:05:00Z'), reasons: [] };
    const h = harness(() => approval);
    h.clock.now = at('2026-06-01T08:00:20Z');
    await h.scheduler.tick();
    assert.deepEqual(h.denied, ['a-1']);
    assert.equal(readSchedules(stateDir)[0]?.lastRun?.status, 'refused');
    assert.ok(h.notices.every((notice) => notice.approval === undefined));
  });

  it('a write waits for the creator, and expires when nobody answers', async () => {
    seed();
    const approval: CommandResult = { status: 'approval_required', approvalId: 'a-2', command: 'npm run report', description: 'report', isDestructive: false, expiresAt: at('2026-06-01T08:05:20Z'), reasons: [] };
    const h = harness(() => approval);
    h.clock.now = at('2026-06-01T08:00:20Z');
    await h.scheduler.tick();
    const waiting = readSchedules(stateDir)[0]?.lastRun;
    assert.equal(waiting?.status, 'waiting');
    assert.equal(waiting?.approvalId, 'a-2');
    assert.equal(h.notices[0]?.approval?.approvalId, 'a-2', 'the approval goes to the creator');
    assert.equal(h.notices[0]?.owner, 42);

    h.clock.now = at('2026-06-01T08:04:00Z');
    assert.equal(h.scheduler.sweep(), 0, 'not yet');
    h.clock.now = at('2026-06-01T08:06:00Z');
    assert.equal(h.scheduler.sweep(), 1);
    assert.equal(readSchedules(stateDir)[0]?.lastRun?.status, 'expired');
    assert.equal(h.scheduler.settled('a-2', 'approved'), false, 'an expired wait is not reopened');
  });

  it('an answered approval settles the run', async () => {
    seed();
    const approval: CommandResult = { status: 'approval_required', approvalId: 'a-3', command: 'npm run report', description: 'report', isDestructive: false, expiresAt: at('2026-06-01T08:05:20Z'), reasons: [] };
    const h = harness(() => approval);
    h.clock.now = at('2026-06-01T08:00:20Z');
    await h.scheduler.tick();
    assert.equal(h.scheduler.settled('a-3', 'approved', done('ok')), true);
    assert.equal(readSchedules(stateDir)[0]?.lastRun?.status, 'ok');
  });

  it('on start: a run missed within the grace window runs once; an older one is skipped and logged', async () => {
    seed({ lastTickAt: at('2026-06-01T07:00:00Z') });
    const late = harness(() => done('ok'));
    late.clock.now = at('2026-06-01T08:07:00Z');
    assert.equal(await late.scheduler.tick(true), 1);
    assert.equal(await late.scheduler.tick(true), 0);

    seed({ lastTickAt: at('2026-06-01T07:00:00Z') });
    const later = harness(() => done('ok'));
    later.clock.now = at('2026-06-01T09:30:00Z');
    assert.equal(await later.scheduler.tick(true), 0);
    assert.equal(later.runs.length, 0);
    assert.equal(readSchedules(stateDir)[0]?.lastRun?.status, 'skipped');
    assert.ok(later.audits.some((entry) => (entry.detail as { event?: string }).event === 'schedule_skipped'));
  });
});
