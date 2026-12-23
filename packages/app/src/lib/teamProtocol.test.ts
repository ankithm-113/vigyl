import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseTeamSnapshot } from './teamProtocol';

const reply = { status: 'team', members: [], pendingInvites: [], isAdmin: true };

test('team snapshots preserve unlimited and numeric seat limits', () => {
  for (const limit of [null, 0, 5, 10_000]) {
    const seats = { used: 2, limit };
    assert.deepEqual(parseTeamSnapshot({ ...reply, seats })?.seats, seats);
  }
});

test('only an explicit null can replace a seat limit count', () => {
  assert.equal(parseTeamSnapshot({ ...reply, seats: { used: 2 } }), null);
  for (const limit of [undefined, -1, 1.5, 10_001, NaN, Infinity, '5', 'null', false, {}, []]) {
    assert.equal(parseTeamSnapshot({ ...reply, seats: { used: 2, limit } }), null, String(limit));
  }
  assert.equal(parseTeamSnapshot({ ...reply, seats: { used: null, limit: null } }), null);
});
