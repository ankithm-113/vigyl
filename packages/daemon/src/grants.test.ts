/**
 * grants.ts (Month 15, feature 50): the store, expiry at use time,
 * revocation, the file's mode and the /grant parser. The daemon flow (an
 * admin approves, a grant lifts a rule, destructive still asks) is in
 * policy.wiring.test.ts.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AuditLog } from './audit-log';
import { GrantError, GrantStore, parseGrantCommand } from './grants';

let stateDir: string;
let clock: Date;

function store(): GrantStore {
  return new GrantStore({ stateDir, now: () => clock });
}

beforeEach(() => {
  stateDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-m15-grants-')), '.vigyl');
  clock = new Date('2026-12-24T10:00:00Z');
});

afterEach(() => {
  fs.rmSync(path.dirname(stateDir), { recursive: true, force: true });
});

describe('GrantStore', () => {
  it('creates a grant for the requester with an expiry, and audits it', () => {
    const grant = store().create({ user: 'dev-member', scope: 'prod:write', minutes: 30, reason: 'hotfix' }, 'dev-admin');
    assert.equal(grant.expiresAt, '2026-12-24T10:30:00.000Z');
    assert.equal(store().active('dev-member', 'prod:write')?.id, grant.id);
    assert.equal(store().active('dev-other', 'prod:write'), undefined);
    assert.equal(store().active('dev-member', 'tool:k8s_restart'), undefined);
    const logged = new AuditLog({ stateDir }).list({ type: 'grant' });
    assert.equal(logged.length, 1);
    assert.equal(logged[0]?.detail['step'], 'created');
  });

  it('refuses self-approval, bad scopes, minutes outside 1-480 and bad reasons', () => {
    const s = store();
    assert.throws(() => s.create({ user: 'a', scope: 'prod:write', minutes: 30, reason: 'x' }, 'a'), GrantError);
    assert.throws(() => s.create({ user: 'a', scope: 'root', minutes: 30, reason: 'x' }, 'b'), GrantError);
    assert.throws(() => s.create({ user: 'a', scope: 'prod:write', minutes: 0, reason: 'x' }, 'b'), GrantError);
    assert.throws(() => s.create({ user: 'a', scope: 'prod:write', minutes: 481, reason: 'x' }, 'b'), GrantError);
    assert.throws(() => s.create({ user: 'a', scope: 'prod:write', minutes: 1.5, reason: 'x' }, 'b'), GrantError);
    assert.throws(() => s.create({ user: 'a', scope: 'prod:write', minutes: 5, reason: '' }, 'b'), GrantError);
    assert.throws(() => s.create({ user: 'a', scope: 'prod:write', minutes: 5, reason: 'a' + String.fromCharCode(10) + 'b' }, 'b'), GrantError);
  });

  it('checks expiry at use time, without the sweep', () => {
    const s = store();
    s.create({ user: 'u', scope: 'prod:write', minutes: 1, reason: 'r' }, 'admin');
    clock = new Date('2026-12-24T10:00:59Z');
    assert.ok(s.active('u', 'prod:write'));
    clock = new Date('2026-12-24T10:01:00Z');
    assert.equal(s.active('u', 'prod:write'), undefined, 'expired at expiresAt even though sweep() never ran');
    assert.equal(s.list()[0]?.status, 'expired');
  });

  it('sweep logs each expiry once and keeps the record for the export', () => {
    const s = store();
    s.create({ user: 'u', scope: 'prod:write', minutes: 1, reason: 'r' }, 'admin');
    clock = new Date('2026-12-24T11:00:00Z');
    assert.equal(s.sweep().length, 1);
    assert.equal(s.sweep().length, 0);
    assert.equal(s.list().length, 1);
    assert.equal(new AuditLog({ stateDir }).list({ type: 'grant' }).filter((e) => e.detail['step'] === 'expired').length, 1);
    clock = new Date('2027-04-01T00:00:00Z');
    s.sweep();
    assert.equal(s.list().length, 0, 'dropped after 90 days');
  });

  it('revoked grants are not active; only the holder or an admin may revoke', () => {
    const s = store();
    const grant = s.create({ user: 'u', scope: 'tool:k8s_restart', minutes: 60, reason: 'r' }, 'admin');
    assert.equal(s.revoke(grant.id, 'someone-else', false).ok, false);
    assert.ok(s.active('u', 'tool:k8s_restart'));
    assert.equal(s.revoke(grant.id, 'u', false).ok, true);
    assert.equal(s.active('u', 'tool:k8s_restart'), undefined);
    assert.equal(s.revoke(grant.id, 'admin', true).ok, false, 'already revoked');
    assert.equal(s.list()[0]?.status, 'revoked');
  });

  it('a hand-edited file that does not validate grants nothing', () => {
    const s = store();
    s.create({ user: 'u', scope: 'prod:write', minutes: 30, reason: 'r' }, 'admin');
    const state = JSON.parse(fs.readFileSync(s.file, 'utf8')) as { grants: Array<Record<string, unknown>> };
    const first = state.grants[0] as Record<string, unknown>;
    first['expiresAt'] = '2030-01-01T00:00:00.000Z';
    fs.writeFileSync(s.file, JSON.stringify(state));
    assert.equal(s.active('u', 'prod:write'), undefined, 'a stretched expiry no longer matches its minutes');
    const self = { ...first, expiresAt: '2026-12-24T10:30:00.000Z', approvedBy: 'u' };
    fs.writeFileSync(s.file, JSON.stringify({ grants: [self] }));
    assert.equal(s.active('u', 'prod:write'), undefined, 'a self-approved grant is refused on load');
  });

  it('writes grants.json 0600 in a 0700 directory', { skip: process.platform === 'win32' }, () => {
    const s = store();
    s.create({ user: 'u', scope: 'prod:write', minutes: 30, reason: 'r' }, 'admin');
    assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
  });
});

describe('parseGrantCommand', () => {
  it('parses a request, list, revoke, approve and deny', () => {
    assert.deepEqual(parseGrantCommand('/grant prod:write 30 hotfix for the outage'), { action: 'request', scope: 'prod:write', minutes: 30, reason: 'hotfix for the outage' });
    assert.deepEqual(parseGrantCommand('/grants'), { action: 'list' });
    assert.deepEqual(parseGrantCommand('/grant list'), { action: 'list' });
    assert.deepEqual(parseGrantCommand('/grant revoke g_0123456789ab'), { action: 'revoke', id: 'g_0123456789ab' });
    const id = '12345678-1234-1234-1234-123456789abc';
    assert.deepEqual(parseGrantCommand('/grant approve ' + id), { action: 'approve', id });
    assert.deepEqual(parseGrantCommand('/grant deny ' + id), { action: 'deny', id });
  });

  it('is not a grant command otherwise', () => {
    assert.equal(parseGrantCommand('grant me prod'), undefined);
    assert.equal(parseGrantCommand('/granted'), undefined);
  });

  it('gives usage for bad scopes, minutes, reasons and ids', () => {
    for (const text of ['/grant', '/grant root 30 x', '/grant prod:write 0 x', '/grant prod:write 481 x', '/grant prod:write 30', '/grant prod:write 1e2 x', '/grant revoke 123', '/grant approve g_0123456789ab', '/grants extra']) {
      assert.equal(parseGrantCommand(text)?.action, 'usage', text);
    }
  });
});
