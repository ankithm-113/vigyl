import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkClaims, claimLabels, extractClaims, parseDf, parseServiceStatus, parseTestSummary, type Evidence } from './claims';

const NL = String.fromCharCode(10);
const lines = (...parts: string[]) => parts.join(NL);

const DF = lines('Filesystem      Size  Used Avail Use% Mounted on', '/dev/sda1        50G   45G  5.0G  91% /', 'tmpfs           2.0G     0  2.0G   0% /dev/shm');
const MAC_DF = lines('Filesystem     Size   Used  Avail Capacity iused ifree %iused  Mounted on', '/dev/disk3s1  460Gi  184Gi  250Gi    43%  2.1M  2.6G    0%   /');

function evidence(commands: Array<[string, number, string]>, tools: Array<[string, string, boolean]> = []): Evidence {
  return { commands: commands.map(([command, exitCode, output]) => ({ command, exitCode, output })), tools: tools.map(([name, text, isError]) => ({ name, text, isError })) };
}

describe('the parsers', () => {
  it('df: Use% on Linux and Capacity on macOS', () => {
    assert.deepEqual(parseDf(DF), [{ mount: '/', percent: 91 }, { mount: '/dev/shm', percent: 0 }]);
    assert.deepEqual(parseDf(MAC_DF), [{ mount: '/', percent: 43 }]);
    assert.deepEqual(parseDf('no table here'), []);
  });

  it('test summaries: node --test, jest, mocha, pytest, go', () => {
    assert.deepEqual(parseTestSummary(lines('ok 1 - a', '# pass 3', '# fail 1')), { passed: 3, failed: 1 });
    assert.deepEqual(parseTestSummary('Tests:       2 failed, 14 passed, 16 total'), { passed: 14, failed: 2 });
    assert.deepEqual(parseTestSummary(lines('  12 passing (40ms)', '  0 failing')), { passed: 12, failed: 0 });
    assert.deepEqual(parseTestSummary('===== 5 passed in 0.12s ====='), { passed: 5, failed: 0 });
    assert.deepEqual(parseTestSummary(lines('ok  example.com/a 0.1s', 'FAIL example.com/b 0.2s')), { passed: 1, failed: 1 });
    assert.equal(parseTestSummary('nothing to see'), undefined);
  });

  it('service status: systemctl, HTTP, health JSON, refused connections', () => {
    assert.equal(parseServiceStatus('   Active: active (running) since Mon')?.up, true);
    assert.equal(parseServiceStatus('   Active: failed (Result: exit-code)')?.up, false);
    assert.equal(parseServiceStatus('HTTP/1.1 200 OK')?.up, true);
    assert.equal(parseServiceStatus('HTTP/2 503')?.up, false);
    assert.equal(parseServiceStatus('{"status": "down"}')?.up, false);
    assert.equal(parseServiceStatus('curl: (7) Failed to connect to localhost port 8080: Connection refused')?.up, false);
    assert.equal(parseServiceStatus('hello'), undefined);
  });
});

describe('claims', () => {
  it('finds checkable statements and ignores plans and questions', () => {
    const claims = extractClaims('The build passed. Disk is at 40.5% used. The api service is up. Run the tests to see if they pass.');
    assert.deepEqual(claims.map((c) => c.kind), ['build', 'disk', 'service']);
    assert.equal(claims[1]!.percent, 40);
    assert.deepEqual(extractClaims('I listed the files in the folder.'), []);
  });

  it('true: a claim the output agrees with is verified', () => {
    const checks = checkClaims('All tests passed. The disk is at 91%.', evidence([['npm test', 0, '# pass 12' + NL + '# fail 0'], ['df -h', 0, DF]]));
    assert.deepEqual(checks.map((c) => c.verdict), ['verified', 'verified']);
    assert.deepEqual(claimLabels(checks), []);
  });

  it('contradicted: the label names the source', () => {
    const checks = checkClaims('Disk is at 40%. The build succeeded. The tests pass.', evidence([['df -h', 0, DF], ['npm run build', 2, 'error TS2304'], ['npm test', 1, 'Tests: 1 failed, 3 passed']]));
    assert.deepEqual(checks.map((c) => c.verdict), ['contradicted', 'contradicted', 'contradicted']);
    assert.equal(checks[0]!.source, 'df (/ at 91%)');
    const labels = claimLabels(checks);
    assert.ok(labels[0]!.includes('contradicted by df (/ at 91%)'));
    assert.ok(labels[1]!.includes('npm run build'));
  });

  it('unverifiable: nothing in the run can say, so it is labelled unverified, never dropped', () => {
    const checks = checkClaims('The api service is up. The build passed.', evidence([['ls', 0, 'a b c']]));
    assert.deepEqual(checks.map((c) => c.verdict), ['unverified', 'unverified']);
    assert.deepEqual(claimLabels(checks), ['"The api service is up": unverified', '"The build passed": unverified']);
  });

  it('service and exit-code claims use tool results and the last exit code', () => {
    const up = checkClaims('The web server is down.', evidence([], [['http_check', 'HTTP/1.1 200 OK', false]]));
    assert.equal(up[0]!.verdict, 'contradicted');
    const exit = checkClaims('It exited with code 0.', evidence([['make', 2, 'error']]));
    assert.equal(exit[0]!.verdict, 'contradicted');
  });
});
