import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { TotpStore, base32Decode, base32Encode, hotp, matchTotp, totpCode, totpPath } from './totp';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-totp-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

/** The RFC 4226 / RFC 6238 SHA-1 test secret, the ASCII digits 1-9 then 0, twice. */
const RFC_KEY = Buffer.from('1234567890'.repeat(2), 'ascii');

describe('HOTP and TOTP against the RFC test vectors', () => {
  it('matches RFC 4226 appendix D (6 digits, counters 0-9)', () => {
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expected.forEach((code, counter) => assert.equal(hotp(RFC_KEY, counter, 6), code));
  });

  it('matches RFC 6238 appendix B for SHA-1 (8 digits)', () => {
    const vectors: Array<[number, string]> = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
      [20000000000, '65353130'],
    ];
    for (const [seconds, code] of vectors) assert.equal(totpCode(RFC_KEY, seconds * 1000, 8), code, 'T=' + seconds);
  });

  it('round-trips base32', () => {
    for (const length of [1, 5, 10, 20, 33]) {
      const bytes = Buffer.from(Array.from({ length }, (_, i) => (i * 37 + 11) % 256));
      assert.deepEqual(base32Decode(base32Encode(bytes)), bytes);
    }
    assert.equal(base32Encode(Buffer.from('foobar', 'ascii')), 'MZXW6YTBOI');
  });

  it('accepts one step either side and nothing further', () => {
    const now = 1_800_000_000_000;
    const step = 30_000;
    assert.notEqual(matchTotp(RFC_KEY, totpCode(RFC_KEY, now), now), undefined);
    assert.notEqual(matchTotp(RFC_KEY, totpCode(RFC_KEY, now - step), now), undefined);
    assert.notEqual(matchTotp(RFC_KEY, totpCode(RFC_KEY, now + step), now), undefined);
    assert.equal(matchTotp(RFC_KEY, totpCode(RFC_KEY, now - 2 * step), now), undefined);
    assert.equal(matchTotp(RFC_KEY, totpCode(RFC_KEY, now + 2 * step), now), undefined);
    assert.equal(matchTotp(RFC_KEY, '12345', now), undefined);
    assert.equal(matchTotp(RFC_KEY, '1234567', now), undefined);
    assert.equal(matchTotp(RFC_KEY, 'abcdef', now), undefined);
  });
});

describe('TotpStore', () => {
  it('verifies a code once: the same code, or an older one, is refused afterwards', () => {
    let now = 1_800_000_000_000;
    const store = new TotpStore(workspace, { now: () => now });
    const { secret, uri } = store.enroll('device-one');
    assert.ok(uri.startsWith('otpauth://totp/'));
    const key = base32Decode(secret);
    const code = totpCode(key, now);
    assert.equal(store.verify('device-one', code), true);
    assert.equal(store.verify('device-one', code), false, 'single use');
    // A code from the previous step is inside the window but older than the one used.
    assert.equal(store.verify('device-one', totpCode(key, now - 30_000)), false);
    now += 30_000;
    assert.equal(store.verify('device-one', totpCode(key, now)), true);
  });

  it('checks the code against the claiming device only', () => {
    const now = 1_800_000_000_000;
    const store = new TotpStore(workspace, { now: () => now });
    const one = store.enroll('device-one');
    store.enroll('device-two');
    const code = totpCode(base32Decode(one.secret), now);
    assert.equal(store.verify('device-two', code), false);
    assert.equal(store.verify('device-three', code), false);
    assert.equal(store.verify('device-one', code), true);
  });

  it('never lists a secret, and writes the file owner-only', { skip: process.platform === 'win32' }, () => {
    const store = new TotpStore(workspace);
    const { secret } = store.enroll('device-one');
    assert.ok(!JSON.stringify(store.list()).includes(secret));
    assert.equal(fs.statSync(totpPath(workspace)).mode & 0o777, 0o600);
  });

  it('refuses everything when the file is corrupt', () => {
    const store = new TotpStore(workspace);
    store.enroll('device-one');
    fs.writeFileSync(totpPath(workspace), '{"version":1,"devices":{"device-one":{"secret":"x"}}}');
    assert.equal(store.verify('device-one', '123456'), false);
  });
});
