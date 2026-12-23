import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatSeats,
  checkLicense,
  formatValidUntil,
  isLicenseKey,
  normaliseKeyInput,
  parseValidateReply,
  validateRequestInit,
} from './license';

// The shape the billing server derives: "vgl_" plus 43 base64url characters.
const GOOD = 'vgl_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde'.slice(0, 43);
const SPACE = String.fromCharCode(32);
const TAB = String.fromCharCode(9);
const NEWLINE = String.fromCharCode(10);

test('a key of the real shape passes', () => {
  assert.equal(GOOD.length, 47);
  assert.ok(isLicenseKey(GOOD));
});

test('the prefix rule matches the server: charset and length only, no required "vgl_"', () => {
  // The server's isLicenseKey does not check the prefix, so this must not either.
  assert.ok(isLicenseKey('abc_' + GOOD.slice(4)));
  // A prefix carrying a character outside the set fails, as on the server.
  assert.equal(isLicenseKey('vgl:' + GOOD.slice(4)), false);
  assert.equal(isLicenseKey('vgl.' + GOOD.slice(4)), false);
});

test('length bounds are 8 to 200, as on the server', () => {
  assert.equal(isLicenseKey('a'.repeat(7)), false);
  assert.ok(isLicenseKey('a'.repeat(8)));
  assert.ok(isLicenseKey('a'.repeat(200)));
  assert.equal(isLicenseKey('a'.repeat(201)), false);
  assert.equal(isLicenseKey(''), false);
});

test('non-strings and odd characters are rejected', () => {
  for (const value of [undefined, null, 42, {}, ['vgl_abcdefgh']]) {
    assert.equal(isLicenseKey(value), false);
  }
  for (const bad of ['vgl_abc/def', 'vgl_abc+def', 'vgl_abc=def', 'vgl_abcdéf', 'vgl_abc<b>def']) {
    assert.equal(isLicenseKey(bad), false, bad);
  }
});

test('whitespace is rejected by the shape check; only the ends are trimmed from input', () => {
  assert.equal(isLicenseKey(SPACE + GOOD), false);
  assert.equal(isLicenseKey(GOOD + NEWLINE), false);
  assert.equal(isLicenseKey(GOOD.slice(0, 10) + SPACE + GOOD.slice(10)), false);
  assert.equal(normaliseKeyInput(SPACE + TAB + GOOD + NEWLINE), GOOD);
  assert.ok(isLicenseKey(normaliseKeyInput(SPACE + GOOD + NEWLINE)));
  assert.equal(isLicenseKey(normaliseKeyInput(GOOD.slice(0, 10) + SPACE + GOOD.slice(10))), false);
});

test('a valid reply is accepted, extra fields ignored', () => {
  const reply = parseValidateReply(200, {
    valid: true,
    plan: 'team',
    seats: 5,
    validUntil: '2027-12-17T00:00:00.000Z',
    teamId: 'team_1',
    extra: 'ignored',
  });
  assert.deepEqual(reply, { kind: 'valid', plan: 'team', seats: 5, validUntil: '2027-12-17T00:00:00.000Z' });
  assert.deepEqual(parseValidateReply(200, { valid: true, plan: 'pro', seats: 1, validUntil: '2027-01-01' }), {
    kind: 'valid',
    plan: 'pro',
    seats: 1,
    validUntil: '2027-01-01',
  });
});

test('{ valid: false } is "invalid" on 200 and on 400', () => {
  assert.deepEqual(parseValidateReply(200, { valid: false }), { kind: 'invalid' });
  assert.deepEqual(parseValidateReply(400, { valid: false }), { kind: 'invalid' });
  assert.deepEqual(parseValidateReply(200, { valid: false, reason: 'expired' }), { kind: 'invalid' });
});

test('malformed replies are "unexpected"', () => {
  for (const body of [null, undefined, 'valid', 1, [], [{ valid: true }], {}, { error: 'Not found' }]) {
    assert.deepEqual(parseValidateReply(200, body), { kind: 'unexpected' }, JSON.stringify(body));
  }
  assert.deepEqual(parseValidateReply(500, { valid: false }), { kind: 'unexpected' });
  assert.deepEqual(parseValidateReply(404, { error: 'Not found' }), { kind: 'unexpected' });
  const good = { valid: true, plan: 'pro', seats: 1, validUntil: '2027-01-01T00:00:00Z' };
  assert.deepEqual(parseValidateReply(201, good), { kind: 'unexpected' });
  assert.deepEqual(parseValidateReply(400, good), { kind: 'unexpected' });
});

test('wrong field types are rejected', () => {
  const base = { valid: true, plan: 'pro', seats: 1, validUntil: '2027-01-01T00:00:00Z' };
  const cases: Record<string, unknown>[] = [
    { ...base, valid: 'true' },
    { ...base, plan: 'free' },
    { ...base, plan: 'Pro' },
    { ...base, plan: undefined },
    { ...base, seats: '1' },
    { ...base, seats: 1.5 },
    { ...base, seats: 0 },
    { ...base, seats: Number.NaN },
    { ...base, validUntil: 1767225600000 },
    { ...base, validUntil: 'not a date' },
    { ...base, validUntil: undefined },
    { ...base, teamId: 7 },
    { ...base, teamId: null },
  ];
  for (const body of cases) {
    assert.deepEqual(parseValidateReply(200, body), { kind: 'unexpected' }, JSON.stringify(body));
  }
});

test('validUntil is formatted as a long UTC date', () => {
  assert.equal(formatValidUntil('2027-12-17T00:00:00.000Z'), '17 December 2027');
  // Late in the UTC day stays on that day, whatever the reader's time zone.
  assert.equal(formatValidUntil('2027-01-31T23:59:59Z'), '31 January 2027');
  assert.equal(formatValidUntil('not a date'), null);
  assert.equal(formatValidUntil(''), null);
});

test('only Enterprise accepts null seats and displays unlimited seats', () => {
  const validUntil = '2027-01-01';
  const body = { valid: true, plan: 'enterprise', seats: null, validUntil };
  const result = parseValidateReply(200, body);
  assert.deepEqual(result, { kind: 'valid', plan: 'enterprise', seats: null, validUntil });
  assert.equal(formatSeats(result.seats), 'Unlimited seats');
  assert.equal(formatSeats(5), '5');
  for (const plan of ['pro', 'team', 'unknown']) {
    assert.deepEqual(parseValidateReply(200, { ...body, plan }), { kind: 'unexpected' });
  }
  for (const seats of [0, 1, undefined, 'unlimited']) {
    assert.deepEqual(parseValidateReply(200, { ...body, seats }), { kind: 'unexpected' });
  }
});

test('the request puts the key in a JSON body under "key", and nowhere else', () => {
  const init = validateRequestInit(GOOD);
  assert.equal(init.method, 'POST');
  assert.deepEqual(init.headers, { 'Content-Type': 'application/json' });
  assert.equal(init.body, JSON.stringify({ key: GOOD }));
  assert.equal(init.credentials, 'omit');
  assert.equal(init.cache, 'no-store');
});

test('checkLicense: a bad shape never reaches the network', async () => {
  let calls = 0;
  const result = await checkLicense('short', 'https://billing.example.com/license/validate', async () => {
    calls += 1;
    return { status: 200, json: async () => ({ valid: false }) };
  });
  assert.deepEqual(result, { kind: 'bad-shape' });
  assert.equal(calls, 0);
});

test('checkLicense: posts the trimmed key to the given URL and parses the reply', async () => {
  const seen: { url: string; body: unknown }[] = [];
  const result = await checkLicense(SPACE + GOOD + NEWLINE, 'https://billing.example.com/license/validate', async (url, init) => {
    seen.push({ url, body: init.body });
    return { status: 200, json: async () => ({ valid: true, plan: 'pro', seats: 1, validUntil: '2027-01-01T00:00:00Z' }) };
  });
  assert.equal(result.kind, 'valid');
  assert.deepEqual(seen, [{ url: 'https://billing.example.com/license/validate', body: JSON.stringify({ key: GOOD }) }]);
  assert.ok(!seen[0]?.url.includes(GOOD));
});

test('checkLicense: a rejected fetch (network or CORS) is "network"', async () => {
  const result = await checkLicense(GOOD, 'https://billing.example.com/license/validate', async () => {
    throw new TypeError('Failed to fetch');
  });
  assert.deepEqual(result, { kind: 'network' });
});

test('checkLicense: a non-JSON body is "unexpected"', async () => {
  const result = await checkLicense(GOOD, 'https://billing.example.com/license/validate', async () => ({
    status: 502,
    json: async () => {
      throw new SyntaxError('Unexpected token <');
    },
  }));
  assert.deepEqual(result, { kind: 'unexpected' });
});

test('checkLicense: no answer within the timeout aborts and is "timeout"', async () => {
  let aborted = false;
  const result = await checkLicense(
    GOOD,
    'https://billing.example.com/license/validate',
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        });
      }),
    20,
  );
  assert.deepEqual(result, { kind: 'timeout' });
  assert.ok(aborted);
});
