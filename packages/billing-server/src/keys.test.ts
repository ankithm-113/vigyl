import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { deriveKey, hashKey, isLicenseKey } from './keys';
import { loadConfig } from './config';

test('derived keys are deterministic, subscription and secret specific, and daemon compatible', () => {
  const secret = 'a'.repeat(32);
  const key = deriveKey(secret, 'sub_one');
  assert.equal(key, deriveKey(secret, 'sub_one'));
  assert.notEqual(key, deriveKey(secret, 'sub_two'));
  assert.notEqual(key, deriveKey('b'.repeat(32), 'sub_one'));
  assert.equal(key, 'vgl_' + createHmac('sha256', secret).update('sub_one').digest('base64url'));
  assert.equal(key.length, 47);
  assert.ok(isLicenseKey(key));
  assert.match(hashKey(key), /^[0-9a-f]{64}$/);
  assert.equal(hashKey(key), createHash('sha256').update(key).digest('hex'));
  for (const value of ['', 'a'.repeat(201), '1234567', '12345678 ', '12345678' + String.fromCharCode(10), null, 12345678]) {
    assert.equal(isLicenseKey(value), false);
  }
});

const env = {
  STRIPE_SECRET_KEY: 'test',
  STRIPE_WEBHOOK_SECRET: 'test',
  STRIPE_PRICE_PRO: 'price_pro',
  STRIPE_PRICE_TEAM: 'price_team',
  LICENSE_KEY_SECRET: 'a'.repeat(32),
  SMTP_HOST: 'smtp.example.test',
  SMTP_USER: 'test',
  SMTP_PASS: 'test',
};

test('config defaults and explicit overrides', () => {
  const defaults = loadConfig(env);
  assert.equal(defaults.port, 3001);
  assert.equal(defaults.smtpPort, 587);
  assert.equal(defaults.publicUrl, 'https://vigyl.dev');
  assert.equal(defaults.mailFrom, 'Vigyl <hello@vigyl.dev>');
  assert.equal(defaults.dbPath, './billing.db');
  const custom = loadConfig({ ...env, PUBLIC_URL: 'https://example.test/', PORT: '4000', SMTP_PORT: '465' });
  assert.equal(custom.publicUrl, 'https://example.test');
  assert.equal(custom.port, 4000);
  assert.equal(custom.smtpPort, 465);
});

test('config rejects missing or invalid variables without echoing values', () => {
  for (const name of Object.keys(env)) {
    assert.throws(() => loadConfig({ ...env, [name]: undefined }), new RegExp(name));
  }
  for (const [name, value] of [
    ['LICENSE_KEY_SECRET', 'too-short'], ['PORT', '65536'], ['SMTP_PORT', '12.5'],
    ['PUBLIC_URL', 'ftp://example.test'], ['DB_PATH', ''], ['MAIL_FROM', ''],
  ] as const) {
    assert.throws(() => loadConfig({ ...env, [name]: value }), (error: Error) => {
      assert.ok(error.message.includes(name));
      if (value) assert.ok(!error.message.includes(value));
      return true;
    });
  }
});
