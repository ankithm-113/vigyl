import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { riskAnnotations, riskLabel } from '../shared/risk';
import { SKIP_POSIX_ONLY, assertNoShell, captureTools, errorText, fakeCli, payload } from '../shared/fake-cli.test';
import { TOOL_RISKS, registerTerraformTools, summarisePlan } from './index';

const NL = String.fromCharCode(10);

const PLAN_OUT = [
  'Terraform will perform the following actions:',
  '',
  '  # aws_instance.new will be created',
  '  + resource "aws_instance" "new" {',
  '  # aws_instance.old will be destroyed',
  '  - resource "aws_instance" "old" {',
  '  # aws_db_instance.main must be replaced',
  '',
  'Plan: 2 to add, 0 to change, 2 to destroy.',
].join(NL);
const SUMMARY = 'Plan: 2 to add, 0 to change, 2 to destroy. Destroys or replaces: aws_instance.old, aws_db_instance.main.';

function setup(timeouts: { read?: number; change?: number } = {}) {
  const fake = fakeCli(['terraform']);
  fs.mkdirSync(path.join(fake.workspace, 'infra'));
  const tools = captureTools((server) => registerTerraformTools(server, {
    env: fake.env, readTimeoutMs: timeouts.read ?? 10_000, changeTimeoutMs: timeouts.change ?? 10_000,
  }));
  const call = (name: string, args: unknown) => tools.get(name)!.call(args);
  return { fake, tools, call, infra: path.join(fake.workspace, 'infra'), plans: path.join(fake.workspace, '.vigyl', 'plans') };
}

describe('terraform server', () => {
  it('registers every tool with its risk; apply is destructive', () => {
    const { tools } = setup();
    assert.deepEqual([...tools.keys()].sort(), Object.keys(TOOL_RISKS).sort());
    for (const [name, tool] of tools) {
      const risk = TOOL_RISKS[name]!;
      assert.ok(tool.config.description.startsWith(riskLabel(risk)), name);
      assert.deepEqual(tool.config.annotations, { ...riskAnnotations(risk) }, name);
    }
    assert.equal(TOOL_RISKS.terraform_apply, 'destructive');
    assert.equal(TOOL_RISKS.terraform_plan, 'read');
    // There is no way to ask for a fresh apply: no directory argument at all.
    assert.deepEqual(Object.keys(tools.get('terraform_apply')!.config.inputSchema).sort(), ['plan_id', 'plan_summary']);
  });

  it('summarises a plan with what it destroys', () => {
    assert.equal(summarisePlan(PLAN_OUT).summary, SUMMARY);
    assert.equal(summarisePlan('No changes. Your infrastructure matches the configuration.').summary, 'No changes.');
  });

  it('plans with exact flags into .vigyl/plans, then applies only that saved plan, once', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call, infra, plans } = setup();
    fake.setRules([
      { when: 'plan', stdout: PLAN_OUT, code: 2, writeOut: 'binary-plan' },
      { when: 'apply', stdout: 'Apply complete! Resources: 2 added, 0 changed, 2 destroyed.' },
    ]);
    const plan = payload(await call('terraform_plan', { dir: 'infra', tf_workspace: 'prod' }));
    assert.equal(plan.summary, SUMMARY);
    const [p] = fake.calls();
    const out = p!.args[5]!;
    assert.ok(out.startsWith('-out=' + plans + path.sep));
    assert.deepEqual(p!.args, ['plan', '-input=false', '-no-color', '-lock=false', '-detailed-exitcode', out]);
    assert.equal(p!.cwd, infra);
    assert.equal(p!.env.TF_WORKSPACE, 'prod');
    assert.equal(p!.env.TF_IN_AUTOMATION, '1');
    assert.equal(p!.env.OPENAI_API_KEY, null);
    const planFile = out.slice(5);
    assert.ok(fs.existsSync(planFile));
    assert.equal(plan.plan_file, path.relative(fake.workspace, planFile).split(path.sep).join('/'));

    const applied = payload(await call('terraform_apply', { plan_id: plan.plan_id, plan_summary: plan.summary }));
    assert.equal(applied.applied, SUMMARY);
    const a = fake.calls()[1]!;
    assert.deepEqual(a.args, ['apply', '-input=false', '-no-color', planFile]);
    assert.equal(a.cwd, infra);
    assert.equal(a.env.TF_WORKSPACE, 'prod');
    assert.equal(fs.existsSync(planFile), false, 'the plan file is removed after apply');
    assert.match(errorText(await call('terraform_apply', { plan_id: plan.plan_id, plan_summary: plan.summary })), /No such plan/);
    assert.equal(fake.calls().length, 2);
    assertNoShell(fake);
  });

  it('refuses an apply whose summary or plan file does not match', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fake.setRules([{ when: 'plan', stdout: PLAN_OUT, code: 2, writeOut: 'binary-plan' }]);
    const p1 = payload(await call('terraform_plan', { dir: 'infra' }));
    assert.match(errorText(await call('terraform_apply', { plan_id: p1.plan_id, plan_summary: 'Plan: 0 to add, 0 to change, 0 to destroy.' })), /does not match/);
    const p2 = payload(await call('terraform_plan', { dir: 'infra' }));
    fs.writeFileSync(path.join(fake.workspace, p2.plan_file), 'swapped-plan');
    assert.match(errorText(await call('terraform_apply', { plan_id: p2.plan_id, plan_summary: p2.summary })), /plan file changed/);
    assert.match(errorText(await call('terraform_apply', { plan_id: 'aaaaaaaaaaaaaaaa', plan_summary: 'x' })), /No such plan/);
    errorText(await call('terraform_apply', { plan_id: '../../etc/passwd', plan_summary: 'x' }));
    assert.equal(fake.calls().filter((c) => c.args[0] === 'apply').length, 0);
  });

  it('returns no plan id when there are no changes, and keeps no file', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call, plans } = setup();
    fake.setRules([{ when: 'plan', stdout: 'No changes. Your infrastructure matches the configuration.', code: 0, writeOut: 'x' }]);
    const plan = payload(await call('terraform_plan', { dir: 'infra' }));
    assert.equal(plan.summary, 'No changes.');
    assert.equal(plan.plan_id, undefined);
    assert.deepEqual(fs.readdirSync(plans), []);
  });

  it('reports a failed plan and removes its file', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call, plans } = setup();
    fake.setRules([{ when: 'plan', stderr: 'Error: Invalid provider configuration', code: 1, writeOut: 'x' }]);
    assert.match(errorText(await call('terraform_plan', { dir: 'infra' })), /terraform failed [(]exit 1[)]/);
    assert.deepEqual(fs.readdirSync(plans), []);
  });

  it('masks sensitive outputs and secret-named keys', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fake.setRules([{ when: 'output', stdout: JSON.stringify({
      url: { sensitive: false, type: 'string', value: 'https://app.example' },
      db_password: { sensitive: true, type: 'string', value: 'hunter-two' },
      cfg: { sensitive: false, value: { host: 'h', api_token: 'tok-placeholder' } },
      odd: { value: 'no-flag-value' },
    }) }]);
    const result = await call('terraform_output', { dir: 'infra' });
    assert.deepEqual(payload(result), { url: 'https://app.example', db_password: '[sensitive]', cfg: { host: 'h', api_token: '[redacted]' }, odd: '[sensitive]' });
    for (const secret of ['hunter-two', 'tok-placeholder', 'no-flag-value']) assert.ok(!result.content[0]!.text.includes(secret));
    assert.deepEqual(fake.calls()[0]!.args, ['output', '-no-color', '-json']);
  });

  it('lists state and workspaces', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fake.setRules([
      { when: 'state list', stdout: 'aws_instance.web' + NL + 'aws_s3_bucket.logs' + NL },
      { when: 'workspace list', stdout: '  default' + NL + '* prod' + NL },
    ]);
    assert.deepEqual(payload(await call('terraform_state_list', { dir: 'infra' })).addresses, ['aws_instance.web', 'aws_s3_bucket.logs']);
    assert.deepEqual(payload(await call('terraform_workspaces', { dir: 'infra' })), [{ name: 'default', current: false }, { name: 'prod', current: true }]);
  });

  it('refuses directories outside the workspace and bad workspace names', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup();
    fs.mkdirSync(path.join(fake.root, 'other'));
    assert.match(errorText(await call('terraform_plan', { dir: '../other' })), /outside the workspace/);
    assert.match(errorText(await call('terraform_state_list', { dir: path.join(fake.root, 'other') })), /outside the workspace/);
    errorText(await call('terraform_plan', { dir: 'infra', tf_workspace: '-chdir=/' }));
    assert.equal(fake.calls().length, 0);
  });

  it('stops a plan at the timeout', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, call } = setup({ read: 300 });
    fake.setRules([{ when: 'plan', sleepMs: 5000 }]);
    assert.match(errorText(await call('terraform_plan', { dir: 'infra' })), /did not finish within/);
  });
});
