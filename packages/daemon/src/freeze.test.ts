import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  FreezeOverrides,
  activeFreeze,
  freezeActive,
  freezesPath,
  isLocalDateTime,
  loadFreezes,
  parseFreezeCommand,
  parseFreezes,
  saveFreezes,
  wallClock,
  weekMinute,
  type Freeze,
} from './freeze';

let workspace: string;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-freeze-'));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

const holiday: Freeze = { id: 'fz_00000001', reason: 'Holiday', tz: 'Asia/Kolkata', start: '2026-12-24T00:00', end: '2026-12-27T00:00' };
const weekend: Freeze = { id: 'fz_00000002', reason: 'Weekend', tz: 'UTC', weekly: { from: 'Fri 16:00', to: 'Mon 08:00' } };

describe('freeze windows', () => {
  it('reads local dates and week times strictly', () => {
    assert.equal(isLocalDateTime('2026-02-28T23:59'), true);
    for (const bad of ['2026-02-30T10:00', '2026-13-01T00:00', '2026-12-24 00:00', '2026-12-24T24:00', '2026-12-24T00:00Z']) assert.equal(isLocalDateTime(bad), false, bad);
    assert.equal(weekMinute('Sun 00:00'), 0);
    assert.equal(weekMinute('Friday 16:30'), 5 * 1440 + 16 * 60 + 30);
    assert.equal(weekMinute('Fri 25:00'), undefined);
  });

  it('a one-time window is in its own time zone, start included and end excluded', () => {
    // 2026-12-23T18:30Z is midnight on the 24th in Kolkata (UTC+5:30).
    assert.equal(wallClock(new Date('2026-12-23T18:30:00Z'), 'Asia/Kolkata'), '2026-12-24T00:00');
    assert.equal(freezeActive(holiday, new Date('2026-12-23T18:29:00Z')), false);
    assert.equal(freezeActive(holiday, new Date('2026-12-23T18:30:00Z')), true);
    assert.equal(freezeActive(holiday, new Date('2026-12-26T18:29:00Z')), true);
    assert.equal(freezeActive(holiday, new Date('2026-12-26T18:30:00Z')), false);
  });

  it('a weekly window wraps past Sunday', () => {
    assert.equal(freezeActive(weekend, new Date('2026-12-25T15:59:00Z')), false, 'Friday before 16:00');
    assert.equal(freezeActive(weekend, new Date('2026-12-25T16:00:00Z')), true, 'Friday 16:00');
    assert.equal(freezeActive(weekend, new Date('2026-12-27T12:00:00Z')), true, 'Sunday');
    assert.equal(freezeActive(weekend, new Date('2026-12-28T07:59:00Z')), true, 'Monday early');
    assert.equal(freezeActive(weekend, new Date('2026-12-28T08:00:00Z')), false, 'Monday 08:00');
  });

  it('refuses a malformed file and fails closed on it', () => {
    for (const bad of [
      { version: 1, freezes: [{ ...holiday, tz: 'Mars/Base' }] },
      { version: 1, freezes: [{ ...holiday, end: '2026-12-23T00:00' }] },
      { version: 1, freezes: [{ ...holiday, weekly: weekend.weekly }] },
      { version: 1, freezes: [{ id: 'fz_00000003', reason: 'x', tz: 'UTC' }] },
      { version: 1, freezes: [holiday, holiday] },
      { version: 1, freezes: [{ ...holiday, reason: 'a' + String.fromCharCode(10) + 'b' }] },
    ]) {
      assert.equal(parseFreezes(bad).status, 'invalid', JSON.stringify(bad));
    }
    fs.mkdirSync(path.join(workspace, '.vigyl'));
    fs.writeFileSync(freezesPath(workspace), '{ not json');
    const check = activeFreeze(loadFreezes(workspace), new Date());
    assert.equal(check.frozen, true, 'an unreadable calendar refuses deploys');
  });

  it('saves 0600 by rename and reads back; a missing file means no freeze', { skip: process.platform === 'win32' ? 'POSIX modes' : false }, () => {
    assert.deepEqual(activeFreeze(loadFreezes(workspace), new Date()), { frozen: false });
    saveFreezes(workspace, [holiday, weekend]);
    assert.equal(fs.statSync(freezesPath(workspace)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(freezesPath(workspace))).mode & 0o777, 0o700);
    const load = loadFreezes(workspace);
    assert.equal(load.status, 'ok');
    const check = activeFreeze(load, new Date('2026-12-25T10:00:00Z'));
    assert.ok(check.frozen && 'freeze' in check && check.freeze.id === holiday.id);
  });
});

describe('freeze overrides', () => {
  it('lets exactly one deploy through, for its own freeze, before it expires', () => {
    let now = 1_000_000;
    const overrides = new FreezeOverrides(() => now);
    overrides.add({ freezeId: holiday.id, reason: 'hotfix', requestedBy: 'slack:U1' }, '1', 30);
    assert.equal(overrides.consume(weekend.id), undefined, 'another freeze');
    assert.ok(overrides.consume(holiday.id), 'first deploy');
    assert.equal(overrides.consume(holiday.id), undefined, 'second deploy');
    overrides.add({ freezeId: holiday.id, reason: 'hotfix', requestedBy: 'slack:U1' }, '1', 30);
    now += 30 * 60_000;
    assert.equal(overrides.consume(holiday.id), undefined, 'expired');
  });

  it('parses /freeze commands; an override needs a reason', () => {
    assert.deepEqual(parseFreezeCommand('/freeze'), { action: 'list' });
    assert.deepEqual(parseFreezeCommand('/freezes'), { action: 'list' });
    assert.deepEqual(parseFreezeCommand('/freeze override customer outage fix'), { action: 'override', reason: 'customer outage fix' });
    assert.equal(parseFreezeCommand('/freeze override')?.action, 'usage');
    assert.equal(parseFreezeCommand('/freeze lift')?.action, 'usage');
    assert.equal(parseFreezeCommand('/freezer'), undefined);
  });
});
