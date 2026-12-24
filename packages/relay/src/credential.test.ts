import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadOrCreateRelayKey, mintClientCredential } from '@vigylx/daemon';
import { issueServerCredential } from '@vigylx/billing-server/dist/relay';
import { claimedRole, verifyClientCredential, verifyServerCredential, SERVER_SIGNING_PREFIX } from './credential';
import { signingKey } from './test-helpers';

const now = Date.now();
const room = 'room_' + randomBytes(6).toString('hex');

function roomKey() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-relay-cred-'));
  try {
    return loadOrCreateRelayKey(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a server credential from the billing server verifies, and its claims come through', () => {
  const key = roomKey();
  const { credential } = issueServerCredential(signingKey, room, key.publicKey, now);
  const claims = verifyServerCredential(credential, signingKey, now);
  assert.deepEqual(claims && { room: claims.room, ck: claims.ck, role: claims.role }, { room, ck: key.publicKey, role: 'server' });
  assert.equal(claimedRole(credential), 'server');
});

test('forged, tampered, expired and wrongly keyed server credentials are refused', () => {
  const key = roomKey();
  const { credential } = issueServerCredential(signingKey, room, key.publicKey, now, 60_000);
  assert.equal(verifyServerCredential(credential, randomBytes(32).toString('hex'), now), undefined);
  assert.equal(verifyServerCredential(credential, signingKey, now + 61_000), undefined);
  const [payload, signature] = credential.split('.') as [string, string];
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
  const changed = Buffer.from(JSON.stringify({ ...claims, room: 'room_someoneelse' }), 'utf8').toString('base64url');
  assert.equal(verifyServerCredential(changed + '.' + signature, signingKey, now), undefined);
  // Signed with the right key but without the domain prefix: refused.
  const bare = createHmac('sha256', signingKey).update(payload).digest('base64url');
  assert.equal(verifyServerCredential(payload + '.' + bare, signingKey, now), undefined);
  // A client-role payload signed with the server key is not a server credential.
  const clientish = Buffer.from(JSON.stringify({ ...claims, role: 'client' }), 'utf8').toString('base64url');
  const sig = createHmac('sha256', signingKey).update(SERVER_SIGNING_PREFIX + clientish).digest('base64url');
  assert.equal(verifyServerCredential(clientish + '.' + sig, signingKey, now), undefined);
  for (const junk of ['', 'a.b.c', 'no-dot', 'x'.repeat(5000)]) assert.equal(verifyServerCredential(junk, signingKey, now), undefined);
});

test('a client credential verifies only against its own room key and room', () => {
  const key = roomKey();
  const other = roomKey();
  const { credential } = mintClientCredential(key, room, 'phone_one', { ttlMs: 60_000, now });
  assert.equal(verifyClientCredential(credential, key.publicKey, room, now)?.sub, 'phone_one');
  assert.equal(verifyClientCredential(credential, other.publicKey, room, now), undefined, 'another room key');
  assert.equal(verifyClientCredential(credential, key.publicKey, 'room_otherroom', now), undefined, 'another room');
  assert.equal(verifyClientCredential(credential, key.publicKey, room, now + 61_000), undefined, 'expired');
});

test('a server credential is never accepted as a client credential, nor the reverse', () => {
  const key = roomKey();
  const server = issueServerCredential(signingKey, room, key.publicKey, now).credential;
  assert.equal(verifyClientCredential(server, key.publicKey, room, now), undefined);
  const client = mintClientCredential(key, room, 'phone_one', { now }).credential;
  assert.equal(verifyServerCredential(client, signingKey, now), undefined);
});
