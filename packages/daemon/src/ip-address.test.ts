import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cidrContains, isPrivateIp, isSpecialIp, mappedV4, networkKey, parseCidr, parseIp, type ParsedIp } from './ip-address';

function ip(text: string): ParsedIp {
  const parsed = parseIp(text);
  assert.ok(parsed !== undefined, text);
  return parsed;
}

describe('IP parsing', () => {
  it('accepts IPv4 and IPv6 and returns the canonical text', () => {
    assert.equal(ip('203.0.113.9').text, '203.0.113.9');
    assert.equal(ip('0.0.0.0').text, '0.0.0.0');
    assert.equal(ip('2001:DB8:0:0:0:0:0:1').text, '2001:db8::1');
    assert.equal(ip('2001:db8::').text, '2001:db8::');
    assert.equal(ip('::1').text, '::1');
    assert.equal(ip('::ffff:192.0.2.1').text, '::ffff:c000:201');
    assert.equal(ip('fe80:0:0:1:0:0:0:1').text, 'fe80:0:0:1::1');
    assert.equal(ip('1:0:0:2:0:0:0:3').text, '1:0:0:2::3');
  });

  it('refuses hostnames, CIDRs, ports, zone ids, octal-looking and malformed text', () => {
    for (const bad of [
      'example.com', 'localhost', 'web-1', '203.0.113.0/24', '2001:db8::/32', '203.0.113.9:22', '[::1]', 'fe80::1%eth0',
      '010.0.0.1', '256.1.1.1', '1.2.3', '1.2.3.4.5', ' 1.2.3.4', '1.2.3.4 ', '1.2.3.4;rm', '', '1::2::3', '1:2:3:4:5:6:7:8:9',
      '12345::1', 'g::1', '1.2.3.4' + String.fromCharCode(10), '::ffff:1.2.3', '0x7f.0.0.1', '1e1.0.0.1',
    ]) {
      assert.equal(parseIp(bad), undefined, JSON.stringify(bad));
    }
  });

  it('CIDRs are for allow-lists: parsed, contained, mapped addresses matched', () => {
    const range = parseCidr('203.0.113.0/24');
    assert.ok(range !== undefined);
    assert.equal(cidrContains(range, ip('203.0.113.200')), true);
    assert.equal(cidrContains(range, ip('203.0.114.1')), false);
    assert.equal(cidrContains(range, ip('::ffff:203.0.113.5')), true);
    const v6 = parseCidr('2001:db8::/32');
    assert.ok(v6 !== undefined);
    assert.equal(cidrContains(v6, ip('2001:db8:ffff::1')), true);
    assert.equal(cidrContains(v6, ip('2001:db9::1')), false);
    assert.equal(parseCidr('1.2.3.4/33'), undefined);
    assert.equal(parseCidr('1.2.3.4/x'), undefined);
    assert.equal(parseCidr('host.example/24'), undefined);
    assert.equal(mappedV4(ip('2001:db8::1')), undefined);
  });

  it('knows private and special ranges', () => {
    for (const text of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1', '169.254.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      assert.equal(isPrivateIp(ip(text)), true, text);
    }
    for (const text of ['203.0.113.9', '172.32.0.1', '8.8.8.8', '2001:db8::1']) assert.equal(isPrivateIp(ip(text)), false, text);
    for (const text of ['0.0.0.0', '255.255.255.255', '224.0.0.1', '::', 'ff02::1']) assert.equal(isSpecialIp(ip(text)), true, text);
    assert.equal(isSpecialIp(ip('203.0.113.9')), false);
  });

  it('the network key is the /24 or /64', () => {
    assert.equal(networkKey(ip('203.0.113.9')), '203.0.113.0/24');
    assert.equal(networkKey(ip('::ffff:203.0.113.9')), '203.0.113.0/24');
    assert.equal(networkKey(ip('2001:db8:1:2:3:4:5:6')), '2001:db8:1:2::/64');
  });
});
