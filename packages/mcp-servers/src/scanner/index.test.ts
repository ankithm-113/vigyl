import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { riskAnnotations, riskLabel } from '../shared/risk';
import { SKIP_POSIX_ONLY, assertNoShell, captureTools, errorText, fakeCli, payload } from '../shared/fake-cli.test';
import {
  TOOL_RISKS,
  fixCommand,
  isImageRef,
  registerScannerTools,
  snykFindings,
  summarise,
  trivyMisconfigurations,
  trivyVulnerabilities,
  type Finding,
} from './index';

function setup(bins: string[] = ['trivy', 'snyk'], extraEnv: Record<string, string> = {}) {
  const fake = fakeCli(bins);
  Object.assign(fake.env, extraEnv);
  const tools = captureTools((server) => registerScannerTools(server, { env: fake.env, timeoutMs: 10_000 }));
  const call = (name: string, args: unknown) => tools.get(name)!.call(args);
  return { fake, tools, call };
}

const FS_REPORT = {
  Results: [
    {
      Target: 'package-lock.json',
      Type: 'npm',
      Vulnerabilities: [
        { VulnerabilityID: 'CVE-2026-0001', PkgName: 'lodash', InstalledVersion: '4.17.20', FixedVersion: '4.17.21, 5.0.1', Severity: 'HIGH', Title: 'Prototype pollution' },
        { VulnerabilityID: 'CVE-2026-0002', PkgName: 'minimist', InstalledVersion: '1.2.0', Severity: 'CRITICAL', Title: 'No fix yet' },
        { VulnerabilityID: 'CVE-2026-0003', PkgName: 'express', InstalledVersion: '4.0.0', FixedVersion: '4.19.2', Severity: 'CRITICAL' },
        { VulnerabilityID: 'CVE-2026-0004', PkgName: 'qs', InstalledVersion: '6.0.0', FixedVersion: '6.11.0', Severity: 'low' },
      ],
    },
    { Target: 'go.mod', Type: 'gomod', Vulnerabilities: [{ VulnerabilityID: 'GO-1', PkgName: 'golang.org/x/net', FixedVersion: '0.23.0', Severity: 'MEDIUM' }] },
  ],
};

describe('scanner server', () => {
  it('registers every tool as a read', () => {
    const { tools } = setup();
    assert.deepEqual([...tools.keys()].sort(), Object.keys(TOOL_RISKS).sort());
    for (const [name, tool] of tools) {
      assert.equal(TOOL_RISKS[name], 'read');
      assert.ok(tool.config.description.startsWith(riskLabel('read')), name);
      assert.deepEqual(tool.config.annotations, { ...riskAnnotations('read') }, name);
    }
  });

  it('summarises a trivy fs scan by severity, critical and fixable first', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fs.mkdirSync(path.join(fake.workspace, 'app'));
    fake.setRules([{ when: 'fs', stdout: JSON.stringify(FS_REPORT) }]);
    const out = payload(await call('scan_trivy_fs', { path: 'app', severity: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] }));
    assert.equal(out.total, 5);
    assert.deepEqual(out.by_severity, { CRITICAL: 2, HIGH: 1, MEDIUM: 1, LOW: 1, UNKNOWN: 0 });
    assert.equal(out.fixable, 4);
    assert.equal(out.scanned, 'app');
    assert.deepEqual(out.top.map((f: Finding) => f.id), ['CVE-2026-0003', 'CVE-2026-0002', 'CVE-2026-0001', 'GO-1', 'CVE-2026-0004']);
    assert.equal(out.top[0].fix, 'npm install express@4.19.2');
    assert.equal(out.top[2].fixed, '4.17.21');
    assert.equal(out.top[3].fix, 'go get golang.org/x/net@v0.23.0');
    const [c] = fake.calls();
    assert.deepEqual(c!.args, ['fs', '--format', 'json', '--quiet', '--scanners', 'vuln', '--severity', 'CRITICAL,HIGH,MEDIUM,LOW', path.join(fake.workspace, 'app')]);
    assert.equal(c!.cwd, fake.workspace);
    assert.equal(c!.env.OPENAI_API_KEY, null);
    assert.equal(c!.env.VIGYL_LICENSE_KEY, null);
    assertNoShell(fake);
  });

  it('keeps at most 20 findings and says how many more', () => {
    const many: Finding[] = [];
    for (let i = 0; i < 25; i++) many.push({ id: 'X-' + i, severity: 'LOW' });
    const out = summarise('t', '.', many);
    assert.equal(out.top.length, 20);
    assert.equal(out.more, 5);
    assert.equal(summarise('t', '.', many.slice(0, 3)).more, undefined);
  });

  it('refuses paths outside the workspace before running trivy', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    assert.match(errorText(await call('scan_trivy_fs', { path: '../' })), /outside the workspace/);
    assert.match(errorText(await call('scan_trivy_config', { path: '/etc' })), /outside the workspace/);
    assert.equal(fake.calls().length, 0);
  });

  it('validates image references so none can be read as a flag', { skip: SKIP_POSIX_ONLY }, async () => {
    for (const good of ['nginx', 'nginx:1.27', 'ghcr.io/org/app:v1.2.3', 'localhost:5000/app', 'registry.example.com:443/team/api@sha256:' + 'a'.repeat(64)]) {
      assert.equal(isImageRef(good), true, good);
    }
    for (const bad of ['--input=x', '-q', 'Nginx', 'nginx:', 'a b', 'a;b', 'app@sha256:short', 'a//b', '../x', 'x$(y)']) {
      assert.equal(isImageRef(bad), false, bad);
    }
    const { fake, call } = setup();
    errorText(await call('scan_trivy_image', { image: '--input=/etc/passwd' }));
    assert.equal(fake.calls().length, 0);
    fake.setRules([{ when: 'image', stdout: JSON.stringify({ Results: [{ Target: 'nginx:1.27 (debian 12)', Type: 'debian', Vulnerabilities: [
      { VulnerabilityID: 'CVE-2026-9', PkgName: 'openssl', InstalledVersion: '3.0.1', FixedVersion: '3.0.14', Severity: 'CRITICAL' },
    ] }] }) }]);
    const out = payload(await call('scan_trivy_image', { image: 'nginx:1.27' }));
    assert.equal(out.by_severity.CRITICAL, 1);
    assert.equal(out.top[0].fix, 'upgrade openssl to 3.0.14');
    assert.deepEqual(fake.calls()[0]!.args, ['image', '--format', 'json', '--quiet', '--scanners', 'vuln', 'nginx:1.27']);
  });

  it('reports failed IaC checks only, with the line and the resolution', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fs.mkdirSync(path.join(fake.workspace, 'infra'));
    fake.setRules([{ when: 'config', stdout: JSON.stringify({ Results: [{ Target: 'infra/main.tf', Misconfigurations: [
      { ID: 'AVD-AWS-0086', AVDID: 'AVD-AWS-0086', Title: 'S3 public access', Severity: 'HIGH', Status: 'FAIL', Resolution: 'Enable block public access', CauseMetadata: { StartLine: 12 } },
      { ID: 'AVD-AWS-0001', Title: 'Passed check', Severity: 'LOW', Status: 'PASS' },
    ] }] }) }]);
    const out = payload(await call('scan_trivy_config', { path: 'infra' }));
    assert.equal(out.total, 1);
    assert.deepEqual(out.top[0], { id: 'AVD-AWS-0086', severity: 'HIGH', title: 'S3 public access', target: 'infra/main.tf', line: 12, fix: 'Enable block public access' });
    assert.deepEqual(fake.calls()[0]!.args, ['config', '--format', 'json', '--quiet', path.join(fake.workspace, 'infra')]);
  });

  it('answers "not installed" when trivy or snyk is missing, and installs nothing', { skip: SKIP_POSIX_ONLY }, async () => {
    const { call } = setup([], { SNYK_TOKEN: 'placeholder' });
    for (const [name, args] of [['scan_trivy_fs', {}], ['scan_trivy_image', { image: 'nginx' }], ['scan_trivy_config', {}], ['scan_snyk_test', {}]] as const) {
      const out = payload(await call(name, args));
      assert.equal(out.installed, false, name);
      assert.match(out.message, /not installed/);
      assert.match(out.message, /does not install/);
    }
  });

  it('does not run snyk without SNYK_TOKEN', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    const out = payload(await call('scan_snyk_test', {}));
    assert.equal(out.configured, false);
    assert.equal(fake.calls().length, 0);
  });

  it('runs snyk test in the project, where exit 1 means issues found', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup(['snyk'], { SNYK_TOKEN: 'placeholder' });
    fs.mkdirSync(path.join(fake.workspace, 'web'));
    const vuln = { id: 'SNYK-JS-AXIOS-1', title: 'SSRF', severity: 'high', packageName: 'axios', version: '0.21.0', fixedIn: ['0.21.2'] };
    fake.setRules([{ when: 'test', code: 1, stdout: JSON.stringify({ packageManager: 'npm', displayTargetFile: 'package-lock.json', vulnerabilities: [vuln, vuln] }) }]);
    const out = payload(await call('scan_snyk_test', { path: 'web', severity_threshold: 'high' }));
    assert.equal(out.total, 1, 'one issue per package, not one per path');
    assert.equal(out.top[0].fix, 'npm install axios@0.21.2');
    const [c] = fake.calls();
    assert.deepEqual(c!.args, ['test', '--json', '--severity-threshold=high']);
    assert.equal(c!.cwd, path.join(fake.workspace, 'web'));

    fake.setRules([{ when: 'test', code: 2, stderr: 'auth failed' }]);
    assert.match(errorText(await call('scan_snyk_test', { path: 'web' })), /snyk failed [(]exit 2[)]/);
  });

  it('turns a failed trivy run into an error, its output fenced', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fake.setRules([{ when: 'fs', code: 1, stderr: 'db download failed' }]);
    const text = errorText(await call('scan_trivy_fs', {}));
    assert.match(text, /trivy failed [(]exit 1[)]/);
    assert.match(text, /db download failed/);
  });

  it('parses reports defensively', () => {
    assert.deepEqual(trivyVulnerabilities(null), []);
    assert.deepEqual(trivyMisconfigurations({ Results: 'x' }), []);
    assert.deepEqual(snykFindings([{ vulnerabilities: [{ id: 'A', severity: 'weird' }] }]), [{ id: 'A', severity: 'UNKNOWN' }]);
    assert.equal(fixCommand('pip', 'django', '4.2.1'), 'pip install django==4.2.1');
    assert.equal(fixCommand('npm', undefined, '1'), undefined);
  });
});
