import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { riskAnnotations, riskLabel } from '../shared/risk';
import { SKIP_POSIX_ONLY, assertNoShell, captureTools, errorText, fakeCli, payload } from '../shared/fake-cli.test';
import { TOOL_RISKS, registerPulumiTools, summarisePreview } from './index';

const PREVIEW = {
  steps: [
    { op: 'create', urn: 'urn:pulumi:dev::web::aws:s3/bucket:Bucket::assets' },
    { op: 'delete', urn: 'urn:pulumi:dev::web::aws:rds/instance:Instance::olddb' },
    { op: 'same', urn: 'urn:pulumi:dev::web::pulumi:pulumi:Stack::web-dev' },
  ],
  changeSummary: { same: 1, delete: 1, create: 1 },
  diagnostics: [{ message: 'warning: deprecated', severity: 'warning' }],
};
const SUMMARY = 'Preview of dev: create 1, delete 1, same 1. Deletes or replaces: olddb.';

function setup(timeouts: { read?: number; change?: number } = {}) {
  const fake = fakeCli(['pulumi']);
  fs.mkdirSync(path.join(fake.workspace, 'stack'));
  const tools = captureTools((server) => registerPulumiTools(server, {
    env: fake.env, readTimeoutMs: timeouts.read ?? 10_000, changeTimeoutMs: timeouts.change ?? 10_000,
  }));
  const call = (name: string, args: unknown) => tools.get(name)!.call(args);
  return { fake, tools, call, dir: path.join(fake.workspace, 'stack') };
}

describe('pulumi server', () => {
  it('registers every tool with its risk; up is destructive', () => {
    const { tools } = setup();
    assert.deepEqual([...tools.keys()].sort(), Object.keys(TOOL_RISKS).sort());
    for (const [name, tool] of tools) {
      const risk = TOOL_RISKS[name]!;
      assert.ok(tool.config.description.startsWith(riskLabel(risk)), name);
      assert.deepEqual(tool.config.annotations, { ...riskAnnotations(risk) }, name);
    }
    assert.equal(TOOL_RISKS.pulumi_up, 'destructive');
  });

  it('summarises a preview in a fixed order', () => {
    assert.equal(summarisePreview('dev', PREVIEW).summary, SUMMARY);
    assert.equal(summarisePreview('dev', {}).summary, 'Preview of dev: no changes reported.');
  });

  it('previews, then runs up --yes only after the same preview again', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call, dir } = setup();
    fake.setRules([
      { when: 'preview', stdout: JSON.stringify(PREVIEW) },
      { when: 'up', stdout: 'Resources: + 1 created, - 1 deleted' },
    ]);
    const preview = payload(await call('pulumi_preview', { dir: 'stack', stack: 'dev' }));
    assert.equal(preview.summary, SUMMARY);
    assert.deepEqual(preview.diagnostics, ['warning: deprecated']);
    const [p] = fake.calls();
    assert.deepEqual(p!.args, ['preview', '--json', '--non-interactive', '--stack', 'dev']);
    assert.equal(p!.cwd, dir);
    assert.equal(p!.env.OPENAI_API_KEY, null);

    const done = payload(await call('pulumi_up', { preview_id: preview.preview_id, preview_summary: preview.summary }));
    assert.equal(done.applied, SUMMARY);
    const calls = fake.calls();
    assert.deepEqual(calls[1]!.args, ['preview', '--json', '--non-interactive', '--stack', 'dev']);
    assert.deepEqual(calls[2]!.args, ['up', '--yes', '--skip-preview', '--non-interactive', '--color', 'never', '--stack', 'dev']);
    assert.equal(calls[2]!.cwd, dir);
    assert.match(errorText(await call('pulumi_up', { preview_id: preview.preview_id, preview_summary: preview.summary })), /No such preview/);
    assertNoShell(fake);
  });

  it('refuses up when the summary is not quoted exactly or the stack changed', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fake.setRules([{ when: 'preview', stdout: JSON.stringify(PREVIEW) }, { when: 'up', stdout: 'done' }]);
    const p1 = payload(await call('pulumi_preview', { dir: 'stack', stack: 'dev' }));
    assert.match(errorText(await call('pulumi_up', { preview_id: p1.preview_id, preview_summary: 'Preview of dev: same 3.' })), /does not match/);
    const p2 = payload(await call('pulumi_preview', { dir: 'stack', stack: 'dev' }));
    fake.setRules([
      { when: 'preview', stdout: JSON.stringify({ ...PREVIEW, changeSummary: { delete: 5 } }) },
      { when: 'up', stdout: 'done' },
    ]);
    assert.match(errorText(await call('pulumi_up', { preview_id: p2.preview_id, preview_summary: p2.summary })), /changed since the preview/);
    assert.equal(fake.calls().filter((c) => c.args[0] === 'up').length, 0);
  });

  it('keeps secret outputs masked and never asks for --show-secrets', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fake.setRules([{ when: 'stack output', stdout: JSON.stringify({ url: 'https://x.example', dbPassword: 'hunter-two', conn: '[secret]' }) }]);
    const result = await call('pulumi_outputs', { dir: 'stack', stack: 'acme/web/prod' });
    assert.deepEqual(payload(result), { url: 'https://x.example', dbPassword: '[redacted]', conn: '[secret]' });
    assert.deepEqual(fake.calls()[0]!.args, ['stack', 'output', '--json', '--stack', 'acme/web/prod']);
    assert.ok(!fake.calls()[0]!.args.includes('--show-secrets'));
  });

  it('lists stacks', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fake.setRules([{ when: 'stack ls', stdout: JSON.stringify([{ name: 'dev', current: true, resourceCount: 4 }]) }]);
    assert.deepEqual(payload(await call('pulumi_stacks', { dir: 'stack' })), [
      { name: 'dev', current: true, update_in_progress: false, resource_count: 4 },
    ]);
  });

  it('refuses flag-like stack names and directories outside the workspace', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    errorText(await call('pulumi_preview', { dir: 'stack', stack: '--show-secrets' }));
    errorText(await call('pulumi_outputs', { dir: 'stack', stack: 'dev --show-secrets' }));
    assert.match(errorText(await call('pulumi_stacks', { dir: '..' })), /outside the workspace/);
    assert.equal(fake.calls().length, 0);
  });

  it('stops a preview at the timeout', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup({ read: 300 });
    fake.setRules([{ when: 'preview', sleepMs: 5000 }]);
    assert.match(errorText(await call('pulumi_preview', { dir: 'stack', stack: 'dev' })), /did not finish within/);
  });
});
