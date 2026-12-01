import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MIN_SECRET_LENGTH, newWorkspaceId, validateWorkspaceDraft, type WorkspaceDraft } from './workspaceForm';

// Shaped exactly like `vigyl device add`: 12 random bytes and 32 random bytes, in hex.
const DEVICE_ID = randomBytes(12).toString('hex');
const SECRET = randomBytes(32).toString('hex');
const LF = String.fromCharCode(10);

function draft(overrides: Partial<WorkspaceDraft> = {}): WorkspaceDraft {
  return { name: 'Office', host: '192.168.1.20', port: '8472', deviceId: DEVICE_ID, secret: SECRET, ...overrides };
}

function errorsOf(overrides: Partial<WorkspaceDraft>) {
  const result = validateWorkspaceDraft(draft(overrides));
  assert.equal(result.ok, false, JSON.stringify(overrides));
  return result.ok ? {} : result.errors;
}

describe('validateWorkspaceDraft', () => {
  it('accepts what `vigyl device add` prints', () => {
    const result = validateWorkspaceDraft(draft());
    assert.deepEqual(result, {
      ok: true,
      workspace: { name: 'Office', host: '192.168.1.20', port: 8472, deviceId: DEVICE_ID },
      secret: SECRET,
    });
  });

  it('trims what was pasted, including a trailing newline after the secret', () => {
    const result = validateWorkspaceDraft(draft({ name: ' Office ', host: ' office.local ', port: ' 9000 ', deviceId: DEVICE_ID + ' ', secret: SECRET + LF }));
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.workspace.host, 'office.local');
      assert.equal(result.workspace.port, 9000);
      assert.equal(result.secret, SECRET);
    }
  });

  it('keeps the secret out of the workspace it returns', () => {
    const result = validateWorkspaceDraft(draft());
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(JSON.stringify(result.workspace).includes(SECRET), false);
  });

  it('requires a name, and keeps it short', () => {
    assert.ok(errorsOf({ name: '   ' }).name);
    assert.ok(errorsOf({ name: 'x'.repeat(41) }).name);
  });

  it('accepts ports 1 to 65535 and nothing else', () => {
    for (const port of ['1', '8472', '65535']) assert.equal(validateWorkspaceDraft(draft({ port })).ok, true, port);
    for (const port of ['0', '65536', '-1', '80.5', '1e3', 'abc', '', '123456', '0x50']) {
      assert.ok(errorsOf({ port }).port, port);
    }
  });

  it('wants a bare host, not a URL', () => {
    assert.ok(errorsOf({ host: '' }).host);
    for (const host of ['ws://192.168.1.20', '192.168.1.20:8472', 'office.local/path', 'has space', 'user@host']) {
      assert.ok(errorsOf({ host }).host, host);
    }
  });

  it('wants a device id in the daemon format', () => {
    assert.ok(errorsOf({ deviceId: '' }).deviceId);
    assert.ok(errorsOf({ deviceId: 'abc' }).deviceId);
    assert.ok(errorsOf({ deviceId: 'has space here' }).deviceId);
  });

  it('wants a secret of at least 32 characters, with nothing inside it but the secret', () => {
    assert.ok(errorsOf({ secret: '' }).secret);
    assert.ok(errorsOf({ secret: 'a'.repeat(MIN_SECRET_LENGTH - 1) }).secret);
    assert.equal(validateWorkspaceDraft(draft({ secret: 'a'.repeat(MIN_SECRET_LENGTH) })).ok, true);
    assert.ok(errorsOf({ secret: SECRET.slice(0, 32) + ' ' + SECRET.slice(32) }).secret);
    assert.ok(errorsOf({ secret: SECRET.slice(0, 32) + LF + SECRET.slice(32) }).secret);
    assert.ok(errorsOf({ secret: 'a'.repeat(257) }).secret);
  });

  it('reports every bad field at once, so the form can mark them all', () => {
    const errors = errorsOf({ name: '', host: 'ws://x', port: '0', deviceId: '', secret: 'short' });
    assert.deepEqual(Object.keys(errors).sort(), ['deviceId', 'host', 'name', 'port', 'secret']);
  });

  it('never puts the secret in an error message', () => {
    const errors = errorsOf({ secret: SECRET.slice(0, 20) });
    assert.equal(JSON.stringify(errors).includes(SECRET.slice(0, 20)), false);
  });
});

describe('newWorkspaceId', () => {
  it('is random and safe as a SecureStore key', () => {
    const a = newWorkspaceId((n) => new Uint8Array(randomBytes(n)));
    const b = newWorkspaceId((n) => new Uint8Array(randomBytes(n)));
    assert.notEqual(a, b);
    assert.match(a, /^ws-[0-9a-f]{16}$/);
  });
});
