import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { allowedExternalUrl, dashboardOrigin, isAllowedNavigation, maskToken } from './navigation';

test('only the exact dashboard origin is allowed', () => {
  assert.equal(isAllowedNavigation('http://127.0.0.1:8473/x', 8473), true);
  assert.equal(isAllowedNavigation('http://127.0.0.1:8473/', 8473), true);
  assert.equal(isAllowedNavigation('http://127.0.0.1:8473/terminal', 8473), true);
  assert.equal(isAllowedNavigation('http://127.0.0.1:8473/login?token=abc', 8473), true);
  assert.equal(isAllowedNavigation('http://127.0.0.1:9000/', 9000), true);
});

test('every other origin is refused', () => {
  for (const raw of [
    'http://127.0.0.1:8474/',
    'http://127.0.0.1/',
    'http://127.0.0.1:80/',
    'http://localhost:8473/',
    'http://127.0.0.1.evil.com:8473/',
    'http://evil.com:8473/',
    'http://evil.com/?http://127.0.0.1:8473/',
    'http://user:pass@127.0.0.1:8473/',
    'http://user@127.0.0.1:8473/',
    'https://127.0.0.1:8473/',
    'http://[::1]:8473/',
    'ws://127.0.0.1:8473/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'about:blank',
    'vigyl://open',
    '',
    'not a url',
  ]) {
    assert.equal(isAllowedNavigation(raw, 8473), false, raw);
  }
});

test('an invalid port allows nothing', () => {
  assert.equal(isAllowedNavigation('http://127.0.0.1:80/', 80), false);
  assert.equal(isAllowedNavigation('http://127.0.0.1:8473/', Number.NaN), false);
  assert.throws(() => dashboardOrigin(70000));
  assert.equal(dashboardOrigin(8473), 'http://127.0.0.1:8473');
});

test('external links: only this repo on GitHub and vigyl.dev, https only', () => {
  assert.equal(allowedExternalUrl('https://github.com/ankithm-113/vigyl'), 'https://github.com/ankithm-113/vigyl');
  assert.equal(allowedExternalUrl('https://github.com/ankithm-113/vigyl/releases'), 'https://github.com/ankithm-113/vigyl/releases');
  assert.equal(allowedExternalUrl('https://vigyl.dev/pricing'), 'https://vigyl.dev/pricing');
  assert.equal(allowedExternalUrl('https://www.vigyl.dev/'), 'https://www.vigyl.dev/');
  assert.equal(allowedExternalUrl('https://VIGYL.dev/docs'), 'https://vigyl.dev/docs');
  for (const raw of [
    'http://vigyl.dev/',
    'https://vigyl.dev.evil.com/',
    'https://evilvigyl.dev/',
    'https://sub.vigyl.dev/',
    'https://vigyl.dev:8443/',
    'https://user@vigyl.dev/',
    'https://github.com/ankithm-113/vigyl-evil',
    'https://github.com/ankithm-113/',
    'https://github.com/someone/vigyl',
    'https://github.com.evil.com/ankithm-113/vigyl',
    'https://gist.github.com/ankithm-113/vigyl',
    'file:///Applications/Calculator.app',
    'javascript:alert(1)',
    'smb://server/share',
    'vigyl://open',
    'not a url',
    42,
  ]) {
    assert.equal(allowedExternalUrl(raw), undefined, String(raw));
  }
});

test('maskToken hides the token and keeps the rest', () => {
  const masked = maskToken('http://127.0.0.1:8473/login?token=SECRETVALUE');
  assert.ok(!masked.includes('SECRETVALUE'));
  assert.ok(masked.startsWith('http://127.0.0.1:8473/login?token='));
  assert.equal(maskToken('http://127.0.0.1:8473/'), 'http://127.0.0.1:8473/');
});
