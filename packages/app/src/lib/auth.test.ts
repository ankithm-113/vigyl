import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { NonceCache, SIGNATURE_WINDOW_MS, authenticate, sign, type AuthorizedDevice } from '@vigylx/daemon';
import {
  AuthConfigError,
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  NONCE_BYTES,
  buildAuthHeaders,
  canonicalString,
  makeNonce,
  signRequest,
} from './auth';

const LF = String.fromCharCode(10);
const nodeRandom = (n: number): Uint8Array => new Uint8Array(randomBytes(n));

// A secret shaped like the ones `vigyl device add` prints: hex text.
const DEVICE: AuthorizedDevice = {
  deviceId: '60d60c2391a55b67b965ffa7',
  secret: '665ef2318c1f4e0b9a7d2c5e8f103b6a4d9e7c2f1a0b5c8d3e6f9a2b4c7d1e09d',
  label: 'test phone',
};

function devices(...list: AuthorizedDevice[]): Map<string, AuthorizedDevice> {
  return new Map(list.map((d) => [d.deviceId, d]));
}

describe('signature compatibility with @vigylx/daemon', () => {
  it('signs the same bytes as the daemon for a hex-looking secret', () => {
    const ts = '1764566400000';
    const nonce = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    assert.equal(
      signRequest(DEVICE.secret, DEVICE.deviceId, ts, nonce),
      sign(DEVICE.secret, DEVICE.deviceId, ts, nonce),
    );
  });

  it('uses the secret as UTF-8 text, not hex-decoded, exactly as the daemon does', () => {
    // If the app hex-decoded the secret, this would differ from the daemon and
    // every real connection would be refused with 4001.
    const ts = '1764566400000';
    const nonce = 'nonce-0001';
    for (const secret of [DEVICE.secret, 'c2VjcmV0LWluLWJhc2U2NA==', 'plain words', 'ünïcödé-ключ-秘密']) {
      assert.equal(signRequest(secret, 'device-1', ts, nonce), sign(secret, 'device-1', ts, nonce), secret);
    }
  });

  it('matches an independent HMAC computed directly with node:crypto', () => {
    // A known-answer check that does not go through either implementation's
    // helpers, so the two cannot drift together unnoticed.
    const data = ['device-1', '1764566400000', 'nonce-0001'].join(LF);
    const expected = createHmac('sha256', 'k3y').update(data).digest('hex');
    assert.equal(signRequest('k3y', 'device-1', '1764566400000', 'nonce-0001'), expected);
    assert.match(expected, /^[0-9a-f]{64}$/);
  });

  it('builds the canonical string with newline separators and nothing else', () => {
    assert.equal(canonicalString('d', '1', 'n'), 'd' + LF + '1' + LF + 'n');
  });
});

describe("buildAuthHeaders against the daemon's authenticate()", () => {
  it('produces headers the daemon accepts', () => {
    const now = Date.now();
    const headers = buildAuthHeaders(DEVICE, { randomBytes: nodeRandom, now });
    const result = authenticate(headers, devices(DEVICE), new NonceCache(), now);
    assert.deepEqual(result, { ok: true, device: DEVICE });
  });

  it('sends exactly the four header names the daemon reads', () => {
    const headers = buildAuthHeaders(DEVICE, { randomBytes: nodeRandom });
    assert.deepEqual(
      Object.keys(headers).sort(),
      [HEADER_DEVICE, HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP].sort(),
    );
    assert.deepEqual(
      [HEADER_DEVICE, HEADER_SIGNATURE, HEADER_TIMESTAMP, HEADER_NONCE],
      ['x-vigyl-device', 'x-vigyl-signature', 'x-vigyl-timestamp', 'x-vigyl-nonce'],
    );
  });

  it('is refused when the same headers are replayed', () => {
    const now = Date.now();
    const nonces = new NonceCache();
    const headers = buildAuthHeaders(DEVICE, { randomBytes: nodeRandom, now });
    assert.equal(authenticate(headers, devices(DEVICE), nonces, now).ok, true);
    assert.deepEqual(authenticate(headers, devices(DEVICE), nonces, now), { ok: false, failure: 'replayed_nonce' });
  });

  it('gives a fresh nonce on every call, so reconnects are not replays', () => {
    const now = Date.now();
    const nonces = new NonceCache();
    for (let i = 0; i < 20; i++) {
      const headers = buildAuthHeaders(DEVICE, { randomBytes: nodeRandom, now });
      assert.equal(authenticate(headers, devices(DEVICE), nonces, now).ok, true, `attempt ${i}`);
    }
  });

  it('is refused with the wrong secret', () => {
    const now = Date.now();
    const headers = buildAuthHeaders({ ...DEVICE, secret: 'not-the-secret' }, { randomBytes: nodeRandom, now });
    assert.deepEqual(authenticate(headers, devices(DEVICE), new NonceCache(), now), { ok: false, failure: 'bad_signature' });
  });

  it('is refused when the hex secret is decoded to bytes first (the easy mistake)', () => {
    const now = Date.now();
    const headers = buildAuthHeaders(DEVICE, { randomBytes: nodeRandom, now });
    const ts = headers[HEADER_TIMESTAMP] ?? '';
    const nonce = headers[HEADER_NONCE] ?? '';
    const wrongKey = Buffer.from(DEVICE.secret, 'hex');
    const data = [DEVICE.deviceId, ts, nonce].join(LF);
    const forged = { ...headers, [HEADER_SIGNATURE]: createHmac('sha256', wrongKey).update(data).digest('hex') };
    assert.deepEqual(authenticate(forged, devices(DEVICE), new NonceCache(), now), { ok: false, failure: 'bad_signature' });
  });

  it('is refused when the phone clock is outside the daemon window, and accepted inside it', () => {
    const daemonNow = Date.now();
    const skewed = buildAuthHeaders(DEVICE, { randomBytes: nodeRandom, now: daemonNow - SIGNATURE_WINDOW_MS - 1_000 });
    assert.deepEqual(authenticate(skewed, devices(DEVICE), new NonceCache(), daemonNow), { ok: false, failure: 'stale_timestamp' });

    const slightlyBehind = buildAuthHeaders(DEVICE, { randomBytes: nodeRandom, now: daemonNow - 60_000 });
    assert.equal(authenticate(slightlyBehind, devices(DEVICE), new NonceCache(), daemonNow).ok, true);
  });

  it('sends the timestamp as whole milliseconds in decimal', () => {
    const headers = buildAuthHeaders(DEVICE, { randomBytes: nodeRandom, now: 1764566400123.9 });
    assert.equal(headers[HEADER_TIMESTAMP], '1764566400123');
  });

  it('trims whitespace pasted around the id and secret, as the daemon trims headers', () => {
    const now = Date.now();
    const headers = buildAuthHeaders(
      { deviceId: '  ' + DEVICE.deviceId + ' ', secret: DEVICE.secret + '  ' },
      { randomBytes: nodeRandom, now },
    );
    assert.equal(authenticate(headers, devices(DEVICE), new NonceCache(), now).ok, true);
  });
});

describe('nonces', () => {
  it("are 32 lowercase hex characters, inside the daemon's accepted format", () => {
    const nonce = makeNonce(nodeRandom);
    assert.equal(nonce.length, NONCE_BYTES * 2);
    assert.match(nonce, /^[0-9a-f]{32}$/);
    assert.match(nonce, /^[A-Za-z0-9_-]{8,128}$/);
  });

  it('refuse a random source that returns the wrong length', () => {
    assert.throws(() => makeNonce(() => new Uint8Array(4)), AuthConfigError);
  });

  it('refuse a random source that returns all zeros', () => {
    assert.throws(() => makeNonce((n) => new Uint8Array(n)), AuthConfigError);
  });
});

describe('bad credentials fail on the phone, not as a silent 4001', () => {
  it('rejects a device id the daemon would refuse', () => {
    for (const deviceId of ['', 'abc', 'has space', 'semi;colon', 'x'.repeat(65)]) {
      assert.throws(() => buildAuthHeaders({ deviceId, secret: 's' }, { randomBytes: nodeRandom }), AuthConfigError, deviceId);
    }
  });

  it('rejects an empty secret', () => {
    assert.throws(() => buildAuthHeaders({ deviceId: DEVICE.deviceId, secret: '   ' }, { randomBytes: nodeRandom }), AuthConfigError);
  });

  it('rejects a clock that returns NaN', () => {
    assert.throws(() => buildAuthHeaders(DEVICE, { randomBytes: nodeRandom, now: Number.NaN }), AuthConfigError);
  });
});
