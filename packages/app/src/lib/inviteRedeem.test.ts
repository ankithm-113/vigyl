import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { redeemInvite, redeemNeedsConsent, type FetchLike } from './inviteRedeem';

const TOKEN = 'vgi_' + 'A'.repeat(43);
const DEVICE = 'a'.repeat(24);
const SECRET = 'b'.repeat(64);

function recorder(status: number, body: unknown) {
  const calls: Array<{ url: string; body: string }> = [];
  const impl: FetchLike = async (url, init) => {
    calls.push({ url, body: init.body });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { calls, impl };
}

test('a LAN host gets nothing until the user consents to plain HTTP', async () => {
  const { calls, impl } = recorder(200, { deviceId: DEVICE, secret: SECRET });
  const refused = await redeemInvite({ host: '192.168.1.20', port: 8472, token: TOKEN, name: 'Asha', plaintextConfirmed: false }, impl);
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.needsConsent, true);
  assert.equal(calls.length, 0, 'the token must not leave the phone without consent');

  const done = await redeemInvite({ host: '192.168.1.20', port: 8472, token: TOKEN, name: 'Asha', plaintextConfirmed: true }, impl);
  assert.deepEqual(done, { ok: true, deviceId: DEVICE, secret: SECRET });
  assert.equal(calls[0]?.url, 'http://192.168.1.20:8472/invite/redeem');
  assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), { token: TOKEN, name: 'Asha' });
});

test('loopback needs no consent; the rule matches the ws:// gate', async () => {
  assert.equal(redeemNeedsConsent('127.0.0.1'), false);
  assert.equal(redeemNeedsConsent('localhost'), false);
  assert.equal(redeemNeedsConsent('10.0.0.5'), true);
  assert.equal(redeemNeedsConsent('127.0.0.1.example.com'), true);
  const { calls, impl } = recorder(200, { deviceId: DEVICE, secret: SECRET });
  const done = await redeemInvite({ host: 'localhost', port: 8472, token: ' ' + TOKEN + ' ', name: ' Me ', plaintextConfirmed: false }, impl);
  assert.equal(done.ok, true);
  assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), { token: TOKEN, name: 'Me' });
});

test('bad input is refused before anything is sent', async () => {
  const { calls, impl } = recorder(200, {});
  const base = { host: '127.0.0.1', port: 8472, token: TOKEN, name: 'Me', plaintextConfirmed: true };
  for (const bad of [
    { ...base, token: 'not-a-token' },
    { ...base, token: TOKEN + 'x' },
    { ...base, name: '' },
    { ...base, name: 'x'.repeat(65) },
    { ...base, name: 'a' + String.fromCharCode(10) + 'b' },
    { ...base, host: 'http://evil.example' },
    { ...base, host: 'host/path' },
    { ...base, port: 0 },
  ]) {
    assert.equal((await redeemInvite(bad, impl)).ok, false);
  }
  assert.equal(calls.length, 0);
});

test('a malformed success reply is rejected, never stored', async () => {
  for (const body of [{}, { deviceId: DEVICE }, { deviceId: 'x', secret: SECRET }, { deviceId: DEVICE, secret: 'short' }, null, 'text']) {
    const { impl } = recorder(200, body);
    const outcome = await redeemInvite({ host: '127.0.0.1', port: 8472, token: TOKEN, name: 'Me', plaintextConfirmed: false }, impl);
    assert.equal(outcome.ok, false);
  }
});

test('refusals: the server reason (bounded), 429, and network failure', async () => {
  const req = { host: '127.0.0.1', port: 8472, token: TOKEN, name: 'Me', plaintextConfirmed: false };
  const said = await redeemInvite(req, recorder(400, { error: 'This invite is not valid. Ask for a new one.' }).impl);
  assert.deepEqual(said, { ok: false, reason: 'This invite is not valid. Ask for a new one.' });
  const long = await redeemInvite(req, recorder(400, { error: 'x'.repeat(500) }).impl);
  assert.equal(!long.ok && long.reason, 'The server refused the invite (400).');
  const limited = await redeemInvite(req, recorder(429, {}).impl);
  assert.match(!limited.ok ? limited.reason : '', /Too many/);
  const down = await redeemInvite(req, async () => { throw new Error('ECONNREFUSED'); });
  assert.match(!down.ok ? down.reason : '', /Could not reach 127.0.0.1:8472/);
});
