import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addShiftCommand, onCallCommand, OnCallRequestError, parseOnCallSnapshot, removeShiftCommand } from './oncallProtocol';

const member = { deviceId: 'a'.repeat(24), name: 'Ari' };
const now = Date.UTC(2027, 0, 1);
const hour = 3_600_000;
const iso = (hours: number) => new Date(now + hours * hour).toISOString();
const shift = (i: number) => ({
  ...member, id: 'sh_' + i.toString(16).padStart(12, '0'), you: true, start: iso(i), end: iso(i + 1),
});
const current = shift(0);
const admin = { status: 'oncall', isAdmin: true, current, upcoming: [shift(1)], members: [member] };
const readOnly = { ...admin, current: null, members: [], isAdmin: false };

test('on-call snapshots cover admins, members, no shifts and the 50-shift boundary', () => {
  const upcoming = Array.from({ length: 50 }, (_, i) => shift(i + 1));
  for (const snapshot of [admin, readOnly, { ...readOnly, upcoming: [] }, { ...admin, upcoming }]) {
    assert.deepEqual(parseOnCallSnapshot(snapshot), snapshot);
  }
  assert.equal(parseOnCallSnapshot({ ...admin, upcoming: [...upcoming, shift(51)] }), null);
});

test('rejects wrong or extra fields, non-admin member lists and invalid member names and ids', () => {
  for (const bad of [null, [], {}, { ...admin, status: 'team' }, { ...admin, current: undefined },
    { ...admin, extra: true }, { ...admin, isAdmin: 1 }, { ...admin, upcoming: null },
    { ...admin, members: {} }, { ...admin, isAdmin: false }, { ...admin, members: [member, member] },
  ]) assert.equal(parseOnCallSnapshot(bad), null);
  for (const bad of [{ name: '' }, { name: true }, { name: 'a'.repeat(65) }, { deviceId: 'a'.repeat(23) },
    { deviceId: 'A'.repeat(24) }, { deviceId: 'z'.repeat(24) }, { extra: false }]) {
    assert.equal(parseOnCallSnapshot({ ...admin, members: [{ ...member, ...bad }] }), null);
    assert.equal(parseOnCallSnapshot({ ...admin, current: { ...current, ...bad } }), null);
  }
});

test('rejects invalid shifts, impossible UTC dates, overlap, duplicates and unsorted rows', () => {
  for (const bad of [{ id: 'sh_' + 'A'.repeat(12) }, { id: 'sh_' + 'a'.repeat(11) }, { id: 'a'.repeat(12) },
    { you: 'yes' }, { end: iso(0) }, { end: iso(745) }, { start: '2027-01-01' },
    { end: '2027-01-01T24:00:00Z' }, { end: '2027-01-02T00:00:00' }, { end: 1 },
    { start: '2026-12-32T00:00:00Z' }, { start: '2027-02-29T00:00:00Z', end: '2027-03-02T00:00:00Z' }]) {
    const row = { ...current, ...bad };
    assert.equal(parseOnCallSnapshot({ ...admin, current: row, upcoming: [] }), null);
    assert.equal(parseOnCallSnapshot({ ...readOnly, upcoming: [row] }), null);
  }
  for (const upcoming of [[shift(2), shift(1)], [{ ...shift(1), id: current.id }], [{ ...shift(1), start: iso(0.5) }]]) {
    assert.equal(parseOnCallSnapshot({ ...admin, upcoming }), null);
  }
});

test('builds exactly the three panel commands, including a shift already underway', () => {
  assert.equal(onCallCommand(), '/oncall');
  assert.equal(addShiftCommand(member.deviceId, iso(-1), iso(1), now), ['/oncall add', member.deviceId, iso(-1), iso(1)].join(' '));
  assert.equal(removeShiftCommand(current.id), '/oncall remove ' + current.id);
  assert.doesNotThrow(() => addShiftCommand(member.deviceId, iso(365 * 24), iso(396 * 24), now));
});

test('builders refuse invalid ids, appended text, impossible dates and invalid periods', () => {
  for (const suffix of ['0', ' /team', String.fromCharCode(10)]) {
    assert.throws(() => removeShiftCommand(current.id + suffix), OnCallRequestError);
    assert.throws(() => addShiftCommand(member.deviceId + suffix, iso(0), iso(1), now), OnCallRequestError);
    assert.throws(() => addShiftCommand(member.deviceId, iso(0), iso(1) + suffix, now), OnCallRequestError);
  }
  for (const [start, end] of [[iso(1), iso(0)], [iso(-2), iso(-1)], [iso(0), iso(745)],
    [iso(8761), iso(8762)], ['2027-02-29T00:00:00Z', '2027-03-02T00:00:00Z']] as const) {
    assert.throws(() => addShiftCommand(member.deviceId, start, end, now), OnCallRequestError);
  }
});
