import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { MAX_SHIFTS, ONCALL_FILE, OnCallStore, isShiftId } from './oncall';
import type { TeamMember } from './team';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-24T12:00:00.000Z');

let stateDir: string;
let members: TeamMember[];
let clock: number;

function id(): string {
  return randomBytes(12).toString('hex');
}
function member(name: string, role: 'admin' | 'member' = 'member'): TeamMember {
  const m: TeamMember = { deviceId: id(), name, role, addedAt: new Date(NOW - DAY).toISOString() };
  members.push(m);
  return m;
}
function store(): OnCallStore {
  return new OnCallStore({ stateDir, team: { members: () => members.map((m) => ({ ...m })) }, now: () => new Date(clock) });
}
const iso = (ms: number): string => new Date(ms).toISOString();
const file = (): string => path.join(stateDir, ONCALL_FILE);

beforeEach(() => {
  stateDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-oncall-')), '.vigyl');
  members = [];
  clock = NOW;
});
afterEach(() => {
  fs.rmSync(path.dirname(stateDir), { recursive: true, force: true });
});

describe('the on-call schedule', () => {
  it('adds a shift for a current member and reports it as current', () => {
    const alice = member('Alice');
    const result = store().add(alice.deviceId, iso(NOW - HOUR), iso(NOW + HOUR), 'owner');
    assert.equal(result.ok, true);
    assert.ok(result.ok && isShiftId(result.shift.id));
    assert.equal(store().current()?.deviceId, alice.deviceId);
    assert.equal(result.ok && result.shift.createdBy, 'owner');
  });

  it('normalises an offset time to UTC', () => {
    const alice = member('Alice');
    const result = store().add(alice.deviceId, '2026-12-25T09:00:00+05:30', '2026-12-25T18:00:00+05:30', 'owner');
    assert.equal(result.ok && result.shift.start, '2026-12-25T03:30:00.000Z');
  });

  it('refuses a shift that ends at or before it starts', () => {
    const alice = member('Alice');
    assert.equal(store().add(alice.deviceId, iso(NOW + HOUR), iso(NOW + HOUR), 'owner').ok, false);
    assert.equal(store().add(alice.deviceId, iso(NOW + 2 * HOUR), iso(NOW + HOUR), 'owner').ok, false);
  });

  it('refuses a shift longer than 31 days', () => {
    const alice = member('Alice');
    assert.equal(store().add(alice.deviceId, iso(NOW), iso(NOW + 31 * DAY), 'owner').ok, true);
    const r = store().add(alice.deviceId, iso(NOW + 40 * DAY), iso(NOW + 40 * DAY + 31 * DAY + 1000), 'owner');
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.reason : '', /31 days/);
  });

  it('refuses a shift that already ended', () => {
    const alice = member('Alice');
    const r = store().add(alice.deviceId, iso(NOW - 2 * HOUR), iso(NOW - HOUR), 'owner');
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.reason : '', /ended/);
  });

  it('refuses a shift starting more than 365 days ahead', () => {
    const alice = member('Alice');
    const r = store().add(alice.deviceId, iso(NOW + 366 * DAY), iso(NOW + 367 * DAY), 'owner');
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.reason : '', /365/);
  });

  it('refuses a device that is not on the team, and one that is not a device id', () => {
    member('Alice');
    assert.equal(store().add(id(), iso(NOW), iso(NOW + HOUR), 'owner').ok, false);
    assert.equal(store().add('not-a-device', iso(NOW), iso(NOW + HOUR), 'owner').ok, false);
  });

  it('refuses times without a zone, and text that is not a time', () => {
    const alice = member('Alice');
    assert.equal(store().add(alice.deviceId, '2026-12-25T09:00:00', '2026-12-25T10:00:00', 'owner').ok, false);
    assert.equal(store().add(alice.deviceId, 'tomorrow', 'later', 'owner').ok, false);
  });

  it('refuses an overlap instead of merging, and allows touching shifts', () => {
    const alice = member('Alice');
    const bob = member('Bob');
    assert.equal(store().add(alice.deviceId, iso(NOW), iso(NOW + 8 * HOUR), 'owner').ok, true);
    const clash = store().add(bob.deviceId, iso(NOW + 7 * HOUR), iso(NOW + 9 * HOUR), 'owner');
    assert.equal(clash.ok, false);
    assert.match(!clash.ok ? clash.reason : '', /overlaps/);
    assert.equal(store().add(bob.deviceId, iso(NOW + 8 * HOUR), iso(NOW + 9 * HOUR), 'owner').ok, true);
    assert.equal(store().shifts().length, 2);
  });

  it('refuses the 501st shift', () => {
    const alice = member('Alice');
    const shifts = [];
    for (let i = 0; i < MAX_SHIFTS; i++) {
      shifts.push({
        id: 'sh_' + i.toString(16).padStart(12, '0'),
        deviceId: alice.deviceId,
        start: iso(NOW + i * HOUR),
        end: iso(NOW + i * HOUR + HOUR / 2),
        createdBy: 'owner',
        createdAt: iso(NOW),
      });
    }
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(file(), JSON.stringify({ shifts }));
    assert.equal(store().shifts().length, 500);
    const r = store().add(alice.deviceId, iso(NOW + 600 * HOUR), iso(NOW + 601 * HOUR), 'owner');
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.reason : '', /500/);
  });

  it('prunes shifts that ended more than 30 days ago, keeps recent ones', () => {
    const alice = member('Alice');
    const s = store();
    assert.equal(s.add(alice.deviceId, iso(NOW), iso(NOW + HOUR), 'owner').ok, true);
    assert.equal(s.add(alice.deviceId, iso(NOW + 2 * HOUR), iso(NOW + 3 * HOUR), 'owner').ok, true);
    clock = NOW + 3 * HOUR + 20 * DAY;
    assert.equal(store().shifts().length, 2);
    clock = NOW + 2 * HOUR + 30 * DAY;
    assert.equal(store().shifts().length, 1);
    clock = NOW + 3 * HOUR + 31 * DAY;
    assert.equal(store().shifts().length, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(file(), 'utf8')), { shifts: [] });
  });

  it('a member removed from the team loses their shifts, on disk too', () => {
    const alice = member('Alice');
    const bob = member('Bob');
    store().add(alice.deviceId, iso(NOW), iso(NOW + HOUR), 'owner');
    store().add(bob.deviceId, iso(NOW + HOUR), iso(NOW + 2 * HOUR), 'owner');
    members = members.filter((m) => m.deviceId !== alice.deviceId);
    assert.equal(store().current(), undefined);
    assert.deepEqual(store().shifts().map((s) => s.deviceId), [bob.deviceId]);
    // Back on the team: the shift does not come back.
    members.push(alice);
    assert.equal(store().current(), undefined);
    const onDisk = JSON.parse(fs.readFileSync(file(), 'utf8')) as { shifts: Array<{ deviceId: string }> };
    assert.deepEqual(onDisk.shifts.map((s) => s.deviceId), [bob.deviceId]);
  });

  it('keeps the schedule on disk while the team reads as empty (an unreadable team.json), and shows it again after', () => {
    const alice = member('Alice');
    store().add(alice.deviceId, iso(NOW), iso(NOW + HOUR), 'owner');
    const saved = members;
    members = [];
    assert.equal(store().current(), undefined);
    assert.deepEqual(store().shifts(), []);
    const onDisk = JSON.parse(fs.readFileSync(file(), 'utf8')) as { shifts: Array<{ deviceId: string }> };
    assert.deepEqual(onDisk.shifts.map((s) => s.deviceId), [alice.deviceId]);
    members = saved;
    assert.equal(store().current()?.deviceId, alice.deviceId);
  });

  it('removes a shift by id and refuses unknown or malformed ids', () => {
    const alice = member('Alice');
    const added = store().add(alice.deviceId, iso(NOW), iso(NOW + HOUR), 'owner');
    assert.ok(added.ok);
    assert.equal(store().remove('sh_000000000000', 'owner').ok, false);
    assert.equal(store().remove('nonsense', 'owner').ok, false);
    assert.equal(store().remove(added.shift.id, 'owner').ok, true);
    assert.equal(store().shifts().length, 0);
  });

  it('writes the file owner-only, atomically, with no temporary files left', () => {
    const alice = member('Alice');
    store().add(alice.deviceId, iso(NOW), iso(NOW + HOUR), 'owner');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
      assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    }
    assert.deepEqual(fs.readdirSync(stateDir), [ONCALL_FILE]);
  });

  it('treats a corrupt file as empty, without throwing, and recovers on the next add', () => {
    const alice = member('Alice');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(file(), '{ not json');
    assert.deepEqual(store().shifts(), []);
    assert.equal(store().current(), undefined);
    assert.equal(store().add(alice.deviceId, iso(NOW), iso(NOW + HOUR), 'owner').ok, true);
    assert.equal(store().shifts().length, 1);
  });

  it('drops bad entries on load and keeps the good ones', () => {
    const alice = member('Alice');
    const good = { id: 'sh_aaaaaaaaaaaa', deviceId: alice.deviceId, start: iso(NOW), end: iso(NOW + HOUR), createdBy: 'owner', createdAt: iso(NOW) };
    const entries = [
      good,
      { ...good, id: 'sh_bbbbbbbbbbbb', start: iso(NOW + 30 * 60 * 1000) }, // overlaps the first
      { ...good, id: 'sh_aaaaaaaaaaaa', start: iso(NOW + 5 * HOUR), end: iso(NOW + 6 * HOUR) }, // repeats an id
      { ...good, id: 'SH_bad' },
      { ...good, id: 'sh_cccccccccccc', start: iso(NOW + 9 * HOUR), end: iso(NOW + 8 * HOUR) }, // backwards
      { ...good, id: 'sh_dddddddddddd', start: iso(NOW + 10 * HOUR), end: iso(NOW + 11 * HOUR), extra: true },
      'not an object',
    ];
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(file(), JSON.stringify({ shifts: entries }));
    assert.deepEqual(store().shifts().map((s) => s.id), ['sh_aaaaaaaaaaaa']);
  });

  it('builds the snapshot: current, upcoming within 30 days sorted, members only for admins', () => {
    const alice = member('Alice', 'admin');
    const bob = member('Bob');
    const s = store();
    s.add(alice.deviceId, iso(NOW - HOUR), iso(NOW + HOUR), 'owner');
    s.add(bob.deviceId, iso(NOW + 3 * DAY), iso(NOW + 4 * DAY), alice.deviceId);
    s.add(alice.deviceId, iso(NOW + 2 * DAY), iso(NOW + 3 * DAY), 'owner');
    s.add(bob.deviceId, iso(NOW + 40 * DAY), iso(NOW + 41 * DAY), 'owner');

    const admin = s.snapshot(alice.deviceId, true);
    assert.equal(admin.status, 'oncall');
    assert.equal(admin.isAdmin, true);
    assert.equal(admin.current?.name, 'Alice');
    assert.equal(admin.current?.you, true);
    assert.deepEqual(admin.upcoming.map((v) => v.name), ['Alice', 'Bob']);
    assert.deepEqual(admin.members, [{ deviceId: alice.deviceId, name: 'Alice' }, { deviceId: bob.deviceId, name: 'Bob' }]);
    assert.deepEqual(Object.keys(admin.upcoming[0]!).sort(), ['deviceId', 'end', 'id', 'name', 'start', 'you']);

    const plain = s.snapshot(bob.deviceId, false);
    assert.equal(plain.isAdmin, false);
    assert.deepEqual(plain.members, []);
    assert.equal(plain.current?.you, false);
    assert.equal(plain.upcoming[1]?.you, true);
  });

  it('has nobody on call between shifts or at the exclusive end', () => {
    const alice = member('Alice');
    store().add(alice.deviceId, iso(NOW + HOUR), iso(NOW + 2 * HOUR), 'owner');
    assert.equal(store().current(), undefined);
    clock = NOW + HOUR;
    assert.equal(store().current()?.deviceId, alice.deviceId);
    clock = NOW + 2 * HOUR;
    assert.equal(store().current(), undefined);
  });
});
