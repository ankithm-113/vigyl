import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { riskAnnotations, riskLabel } from '../shared/risk';
import { SKIP_POSIX_ONLY, assertNoShell, captureTools, errorText, fakeCli, payload } from '../shared/fake-cli.test';
import { TOOL_RISKS, manifestResources, registerHelmTools } from './index';

const NL = String.fromCharCode(10);

function setup(timeouts: { read?: number; change?: number } = {}) {
  const fake = fakeCli(['helm']);
  const tools = captureTools((server) => registerHelmTools(server, {
    env: fake.env, readTimeoutMs: timeouts.read ?? 10_000, changeTimeoutMs: timeouts.change ?? 10_000,
  }));
  const call = (name: string, args: unknown) => tools.get(name)!.call(args);
  return { fake, tools, call };
}

const MANIFEST = [
  '---',
  '# Source: web/templates/secret.yaml',
  'apiVersion: v1',
  'kind: Secret',
  'metadata:',
  '  name: web-db',
  '  labels:',
  '    name: not-this-one',
  'data:',
  '  password: c2VjcmV0LXZhbHVl',
  '---',
  '# Source: web/templates/deploy.yaml',
  'apiVersion: apps/v1',
  'kind: Deployment',
  'metadata:',
  '  name: "web"',
  'spec:',
  '  replicas: 2',
].join(NL);

function chartIn(workspace: string): { chart: string; values: string } {
  const chart = path.join(workspace, 'charts', 'web');
  fs.mkdirSync(path.join(chart, 'templates'), { recursive: true });
  fs.writeFileSync(path.join(chart, 'Chart.yaml'), 'name: web' + NL + 'version: 1.2.0' + NL);
  const values = path.join(workspace, 'values-prod.yaml');
  fs.writeFileSync(values, 'replicas: 2' + NL);
  return { chart, values };
}

describe('helm server', () => {
  it('registers every tool with its risk label and annotations', () => {
    const { tools } = setup();
    assert.deepEqual([...tools.keys()].sort(), Object.keys(TOOL_RISKS).sort());
    for (const [name, tool] of tools) {
      const risk = TOOL_RISKS[name]!;
      assert.ok(tool.config.description.startsWith(riskLabel(risk)), name);
      assert.deepEqual(tool.config.annotations, { ...riskAnnotations(risk) }, name);
    }
    assert.equal(TOOL_RISKS.helm_upgrade, 'write');
    assert.equal(TOOL_RISKS.helm_rollback, 'write');
    assert.equal(TOOL_RISKS.helm_upgrade_preview, 'read');
  });

  it('lists releases with exact args, in the workspace, without Vigyl keys', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fake.setRules([{ when: 'list', stdout: JSON.stringify([{ name: 'web', namespace: 'prod', revision: '4', status: 'deployed', chart: 'web-1.2.0' }]) }]);
    const out = payload(await call('helm_list', { namespace: 'prod' }));
    assert.equal(out[0].name, 'web');
    assert.equal(out[0].status, 'deployed');
    const [c] = fake.calls();
    assert.deepEqual(c!.args, ['list', '--output', 'json', '--max', '256', '--namespace', 'prod']);
    assert.equal(c!.cwd, fake.workspace);
    assert.equal(c!.env.OPENAI_API_KEY, null);
    assert.equal(c!.env.VIGYL_LICENSE_KEY, null);
    assert.equal(c!.env.KUBECONFIG, fake.env.KUBECONFIG);
    fake.clear();
    await call('helm_list', { all_namespaces: true });
    assert.deepEqual(fake.calls()[0]!.args, ['list', '--output', 'json', '--max', '256', '--all-namespaces']);
  });

  it('redacts secrets in values by key name', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fake.setRules([{ when: 'get values', stdout: JSON.stringify({ replicas: 2, db: { password: 'hunter-two', host: 'db' }, apiKey: 'abc', auth: { token: 'xyz' } }) }]);
    const result = await call('helm_get_values', { release: 'web', namespace: 'prod', all: true, revision: 3 });
    const out = payload(result);
    assert.deepEqual(out, { replicas: 2, db: { password: '[redacted]', host: 'db' }, apiKey: '[redacted]', auth: { token: '[redacted]' } });
    for (const secret of ['hunter-two', 'abc', 'xyz']) assert.ok(!result.content[0]!.text.includes(secret));
    assert.deepEqual(fake.calls()[0]!.args, ['get', 'values', 'web', '--output', 'json', '--all', '--revision', '3', '--namespace', 'prod']);
  });

  it('refuses names that would be read as flags, before running helm', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    errorText(await call('helm_status', { release: '--kube-context=other' }));
    errorText(await call('helm_status', { release: 'web', namespace: '-A' }));
    errorText(await call('helm_history', { release: 'Web' }));
    assert.equal(fake.calls().length, 0);
  });

  it('shows status without values or manifest', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fake.setRules([{ when: 'status', stdout: JSON.stringify({
      name: 'web', namespace: 'prod', version: 4, info: { status: 'deployed', notes: 'hello' },
      config: { password: 'hunter-two' }, manifest: 'kind: Secret', chart: { metadata: { name: 'web', version: '1.2.0' } },
    }) }]);
    const result = await call('helm_status', { release: 'web', namespace: 'prod' });
    const out = payload(result);
    assert.equal(out.revision, 4);
    assert.equal(out.chart_version, '1.2.0');
    assert.ok(!result.content[0]!.text.includes('hunter-two'));
    assert.ok(!result.content[0]!.text.includes('kind: Secret'));
  });

  it('reads kind/name from a manifest, not label names or data', () => {
    assert.deepEqual(manifestResources(MANIFEST), ['Secret/web-db', 'Deployment/web']);
  });

  it('upgrades only what the dry run showed, with --atomic, quoted exactly', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    const { chart, values } = chartIn(fake.workspace);
    const dryRun = JSON.stringify({ version: 5, manifest: MANIFEST, chart: { metadata: { name: 'web', version: '1.2.0' } }, info: { notes: 'n' } });
    fake.setRules([
      { when: 'upgrade web ' + chart + ' --dry-run', stdout: dryRun },
      { when: 'upgrade web ' + chart + ' --atomic', stdout: JSON.stringify({ version: 5, info: { status: 'deployed' } }) },
    ]);
    const previewResult = await call('helm_upgrade_preview', { release: 'web', chart: 'charts/web', values_file: 'values-prod.yaml', namespace: 'prod' });
    const preview = payload(previewResult);
    assert.ok(!previewResult.content[0]!.text.includes('c2VjcmV0LXZhbHVl'), 'Secret data must not leave');
    assert.match(preview.summary, /Upgrade web in prod to chart web 1.2.0 [(]revision 5[)]/);
    assert.match(preview.summary, /2 resources: Secret[/]web-db, Deployment[/]web/);
    assert.deepEqual(fake.calls()[0]!.args, ['upgrade', 'web', chart, '--dry-run', '--output', 'json', '--values', values, '--namespace', 'prod']);

    // A summary that is not the preview's is refused, and the preview is used up.
    errorText(await call('helm_upgrade', { preview_id: preview.preview_id, preview_summary: 'Upgrade web, 0 resources.' }));
    assert.match(errorText(await call('helm_upgrade', { preview_id: preview.preview_id, preview_summary: preview.summary })), /No such preview/);
    assert.equal(fake.calls().length, 1);

    const again = payload(await call('helm_upgrade_preview', { release: 'web', chart: 'charts/web', values_file: 'values-prod.yaml', namespace: 'prod' }));
    const done = payload(await call('helm_upgrade', { preview_id: again.preview_id, preview_summary: again.summary }));
    assert.equal(done.revision, 5);
    assert.deepEqual(fake.calls()[2]!.args, [
      'upgrade', 'web', chart, '--atomic', '--timeout', '10m0s', '--output', 'json', '--values', values, '--namespace', 'prod',
    ]);
    assertNoShell(fake);
  });

  it('refuses an upgrade when the chart or values changed after the preview', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    const { chart, values } = chartIn(fake.workspace);
    fake.setRules([{ when: 'upgrade web ' + chart + ' --dry-run', stdout: JSON.stringify({ version: 2, manifest: MANIFEST }) }]);
    const p1 = payload(await call('helm_upgrade_preview', { release: 'web', chart: 'charts/web', values_file: 'values-prod.yaml' }));
    fs.writeFileSync(values, 'replicas: 0' + NL);
    assert.match(errorText(await call('helm_upgrade', { preview_id: p1.preview_id, preview_summary: p1.summary })), /changed since the preview/);
    const p2 = payload(await call('helm_upgrade_preview', { release: 'web', chart: 'charts/web', values_file: 'values-prod.yaml' }));
    fs.writeFileSync(path.join(chart, 'templates', 'job.yaml'), 'kind: Job');
    assert.match(errorText(await call('helm_upgrade', { preview_id: p2.preview_id, preview_summary: p2.summary })), /changed since the preview/);
    assert.equal(fake.calls().filter((c) => c.args.includes('--atomic')).length, 0);
  });

  it('refuses a chart or values file outside the workspace', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    const outside = path.join(fake.root, 'evil-chart');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(fake.root, 'evil.yaml'), 'x: 1');
    fs.symlinkSync(outside, path.join(fake.workspace, 'linked-chart'));
    assert.match(errorText(await call('helm_upgrade_preview', { release: 'web', chart: '../evil-chart' })), /outside the workspace/);
    assert.match(errorText(await call('helm_upgrade_preview', { release: 'web', chart: outside })), /outside the workspace/);
    assert.match(errorText(await call('helm_upgrade_preview', { release: 'web', chart: 'linked-chart' })), /outside the workspace/);
    chartIn(fake.workspace);
    assert.match(errorText(await call('helm_upgrade_preview', { release: 'web', chart: 'charts/web', values_file: '../evil.yaml' })), /outside the workspace/);
    assert.equal(fake.calls().length, 0);
  });

  it('rolls back with --wait and a revision', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fake.setRules([{ when: 'rollback', stdout: 'Rollback was a success! Happy Helming!' }]);
    payload(await call('helm_rollback', { release: 'web', namespace: 'prod', revision: 3 }));
    assert.deepEqual(fake.calls()[0]!.args, ['rollback', 'web', '3', '--wait', '--timeout', '10m0s', '--namespace', 'prod']);
  });

  it('reports a helm failure fenced, a timeout and a missing helm', { skip: SKIP_POSIX_ONLY }, async () => {
    // The failure case gets the normal limit: a 300 ms one made a slow start of
    // the fake helm (a loaded machine) look like a timeout. Only the deliberate
    // timeout below uses the short limit.
    const slow = setup();
    slow.fake.setRules([{ when: 'history', stderr: 'Error: release: not found', code: 1 }]);
    const failed = errorText(await slow.call('helm_history', { release: 'web' }));
    assert.match(failed, /helm failed [(]exit 1[)]/);
    assert.ok(failed.includes('<<<VIGYL_DATA'));
    const { fake, call } = setup({ read: 300 });
    fake.setRules([{ when: 'list', sleepMs: 5000 }]);
    assert.match(errorText(await call('helm_list', {})), /did not finish within/);
    fs.rmSync(path.join(fake.bin, 'helm'));
    assert.match(errorText(await call('helm_list', {})), /not installed/);
  });

  it('says so when VIGYL_WORKSPACE is missing', async () => {
    const tools = captureTools((server) => registerHelmTools(server, { env: { PATH: '/nonexistent' } }));
    assert.match(errorText(await tools.get('helm_list')!.call({})), /VIGYL_WORKSPACE is not set/);
  });
});
