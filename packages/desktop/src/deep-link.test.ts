import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { deepLinkFromArgv, describeRefusedLink, parseDeepLink, targetPath } from './deep-link';

test('the three allowed links (and a trailing slash on open)', () => {
  assert.equal(parseDeepLink('vigyl://open'), 'home');
  assert.equal(parseDeepLink('vigyl://open/'), 'home');
  assert.equal(parseDeepLink('vigyl://open/history'), 'history');
  assert.equal(parseDeepLink('vigyl://open/terminal'), 'terminal');
  assert.equal(targetPath('home'), '/');
  assert.equal(targetPath('history'), '/');
  assert.equal(targetPath('terminal'), '/terminal');
});

test("the guide's command and connect links are refused", () => {
  for (const raw of [
    'vigyl://command?cmd=x',
    'vigyl://command?cmd=rm%20-rf%20~',
    'vigyl://connect?token=y',
    'vigyl://connect?host=evil.example&token=y',
    'vigyl://open?cmd=x',
    'vigyl://open/terminal?cmd=x',
    'vigyl://open/terminal?',
  ]) {
    assert.equal(parseDeepLink(raw), undefined, raw);
  }
});

test('other hosts, paths and fragments are refused', () => {
  for (const raw of [
    'vigyl://',
    'vigyl:open',
    'vigyl:/open',
    'vigyl:///open',
    'vigyl://open/settings',
    'vigyl://open/history/',
    'vigyl://open/terminal/x',
    'vigyl://open//terminal',
    'vigyl://open/./terminal',
    'vigyl://open/history/../terminal',
    'vigyl://open#terminal',
    'vigyl://open/terminal#x',
    'vigyl://other/terminal',
    'vigyl://open:80/terminal',
    'vigyl://user@open/terminal',
    'vigyl://open./terminal',
    'http://open/terminal',
    'https://vigyl.dev/open',
    'javascript:alert(1)',
  ]) {
    assert.equal(parseDeepLink(raw), undefined, raw);
  }
});

test('case tricks, encoded slashes, whitespace and control bytes are refused', () => {
  const tab = String.fromCharCode(9);
  const nul = String.fromCharCode(0);
  const nl = String.fromCharCode(10);
  for (const raw of [
    'VIGYL://open',
    'Vigyl://open/terminal',
    'vigyl://OPEN/terminal',
    'vigyl://open/Terminal',
    'vigyl://open/TERMINAL',
    'vigyl://open%2Fterminal',
    'vigyl://open/%74erminal',
    'vigyl://open/terminal%2F',
    'vigyl://open%2fhistory',
    ' vigyl://open',
    'vigyl://open ',
    'vigyl://open/' + tab + 'terminal',
    'vigyl://open' + nl,
    'vigyl://open' + nul,
    'vigyl://open/termin' + String.fromCharCode(0x430) + 'l',
    'vigyl://open/' + 'x'.repeat(100),
  ]) {
    assert.equal(parseDeepLink(raw), undefined, JSON.stringify(raw));
  }
});

test('non-strings are refused', () => {
  for (const raw of [undefined, null, 1, {}, ['vigyl://open']]) assert.equal(parseDeepLink(raw), undefined);
});

test('the log line for a refused link never contains its query or fragment', () => {
  const described = describeRefusedLink('vigyl://connect?host=x&token=SECRET123');
  assert.ok(!described.includes('SECRET123'));
  assert.ok(!described.includes('token'));
  assert.ok(described.startsWith('vigyl://connect'));
  assert.ok(!describeRefusedLink('vigyl://command#cmd=rm').includes('rm'));
  assert.ok(!describeRefusedLink('vigyl://open' + String.fromCharCode(10) + 'x').includes(String.fromCharCode(10)));
});

test('the link is found in a second instance argv', () => {
  assert.equal(deepLinkFromArgv(['/app/Vigyl', '--flag', 'vigyl://open/terminal']), 'vigyl://open/terminal');
  assert.equal(deepLinkFromArgv(['/app/Vigyl']), undefined);
  // Found case-insensitively, then refused by the strict parser.
  assert.equal(parseDeepLink(deepLinkFromArgv(['x', 'VIGYL://open'])), undefined);
});
