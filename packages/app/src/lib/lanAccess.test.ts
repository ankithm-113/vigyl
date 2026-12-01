import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { isLoopbackHost, needsPlaintextConfirmation } from './lanAccess';
import type { Workspace } from './storage';

const lan: Workspace = { id: 'office', name: 'Office', host: '192.168.1.20', port: 8472, deviceId: 'device-1' };

test('only addresses that never leave the phone are exempt', () => {
  for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', 'LocalHost', 'localhost.', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of ['192.168.1.20', '10.0.0.5', 'office.local', '0.0.0.0', '128.0.0.1', '127.0.0.1.example.com', 'localhost.example.com', 'notlocalhost', '127.0.0', '127.0.0.999', '']) {
    assert.equal(isLoopbackHost(host), false, host);
  }
});

test('a LAN server needs confirmation until the user agrees for that exact host', () => {
  assert.equal(needsPlaintextConfirmation(lan), true);
  assert.equal(needsPlaintextConfirmation({ ...lan, plaintextConfirmedHost: '192.168.1.20' }), false);
  // A go-ahead for one host never covers another.
  assert.equal(needsPlaintextConfirmation({ ...lan, host: '192.168.1.21', plaintextConfirmedHost: '192.168.1.20' }), true);
});

test('loopback servers never ask', () => {
  assert.equal(needsPlaintextConfirmation({ ...lan, host: '127.0.0.1' }), false);
  assert.equal(needsPlaintextConfirmation({ ...lan, host: 'localhost' }), false);
});
