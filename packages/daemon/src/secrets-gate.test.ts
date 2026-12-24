import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { SKIP_POSIX_ONLY, fakeBin, type FakeBin } from './fake-bin.test';
import { DEPLOY_TOOLS } from './deploy-watch';
import {
  SECRETS_GATE_TOOLS,
  SecretsGate,
  SecretsGateConfigSchema,
  blockReason,
  findingsMessage,
  parseGitleaksReport,
} from './secrets-gate';

const fakes: FakeBin[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0)) fake.cleanup();
});

function setup(config: Partial<{ enabled: boolean; block: boolean; timeout_seconds: number }> = {}, bins = ['gitleaks']) {
  const fake = fakeBin(bins);
  fakes.push(fake);
  let missing = 0;
  const gate = new SecretsGate({
    config: SecretsGateConfigSchema.parse({ enabled: true, ...config }),
    workspace: fake.workspace,
    env: fake.env,
    onMissing: () => {
      missing++;
    },
  });
  return { fake, gate, missing: () => missing };
}

function leak(workspace: string, file: string, line: number, rule: string): Record<string, unknown> {
  // The shape gitleaks writes with --redact: Secret and Match are already masked.
  return { RuleID: rule, File: path.join(workspace, file), StartLine: line, Secret: 'REDACTED', Match: 'key = REDACTED', Description: 'x' };
}

describe('secrets gate', () => {
  it('is off by default and blocks by default once on', () => {
    const config = SecretsGateConfigSchema.parse({});
    assert.equal(config.enabled, false);
    assert.equal(config.block, true);
    for (const tool of ['vercel_redeploy', 'railway_deploy', 'argocd_sync', 'helm_upgrade', 'k8s_apply', 'terraform_apply', 'pulumi_up']) {
      assert.ok(SECRETS_GATE_TOOLS.has(tool), tool);
    }
    assert.equal(SECRETS_GATE_TOOLS.has('helm_list'), false);
    for (const tool of DEPLOY_TOOLS) assert.ok(SECRETS_GATE_TOOLS.has(tool), 'every deploy-watch tool is gated: ' + tool);
  });

  it('runs nothing when off', async () => {
    const { fake, gate } = setup({ enabled: false });
    assert.deepEqual(await gate.check(), { status: 'off' });
    assert.equal(fake.calls().length, 0);
  });

  it('runs gitleaks with --no-git --redact on the workspace, no shell, without Vigyl keys', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, gate } = setup();
    fake.setRules([{ when: 'gitleaks detect', report: '[]', code: 0 }]);
    assert.deepEqual(await gate.check(), { status: 'clean' });
    const [c] = fake.calls();
    assert.deepEqual(c!.args.slice(0, 7), ['detect', '--no-git', '--source', fake.workspace, '--report-format', 'json', '--redact']);
    assert.ok(c!.args.includes('--report-path'));
    assert.equal(c!.cwd, fake.workspace);
    assert.equal(c!.env.OPENAI_API_KEY, null);
    assert.equal(c!.env.VIGYL_LICENSE_KEY, null);
    assert.equal(fs.existsSync(path.join(fake.root, 'pwned')), false);
    assert.equal(fs.existsSync(path.join(fake.workspace, 'pwned')), false);
    // The private report directory is removed afterwards.
    const reportDir = path.dirname(c!.args[c!.args.indexOf('--report-path') + 1]!);
    assert.equal(fs.existsSync(reportDir), false);
  });

  it('blocks on findings with file, line and rule, never the secret', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, gate } = setup();
    const report = [leak(fake.workspace, 'config/app.env', 3, 'generic-api-key'), leak(fake.workspace, 'src/db.ts', 12, 'postgres-url')];
    fake.setRules([{ when: 'gitleaks detect', report: JSON.stringify(report), code: 1 }]);
    const verdict = await gate.check();
    assert.equal(verdict.status, 'findings');
    if (verdict.status !== 'findings') return;
    assert.equal(verdict.blocked, true);
    assert.deepEqual(verdict.findings, [
      { file: 'config/app.env', line: 3, rule: 'generic-api-key' },
      { file: 'src/db.ts', line: 12, rule: 'postgres-url' },
    ]);
    const message = blockReason(verdict)!;
    assert.match(message, /Deploy blocked: gitleaks found 2 possible secrets/);
    assert.match(message, /config[/]app.env:3 [(]generic-api-key[)]/);
    assert.ok(!message.includes('REDACTED') && !message.includes('key ='), 'no Secret or Match field reaches the message');
  });

  it('drops Secret and Match even from an unredacted report', () => {
    const marker = 'plain-value-that-must-not-show';
    const findings = parseGitleaksReport(JSON.stringify([{ RuleID: 'r', File: 'a.txt', StartLine: 1, Secret: marker, Match: marker }]), '/w');
    assert.ok(!JSON.stringify(findings).includes(marker));
    assert.ok(!findingsMessage(findings, true).includes(marker));
  });

  it('reports but does not block when block is false', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, gate } = setup({ block: false });
    fake.setRules([{ when: 'gitleaks detect', report: JSON.stringify([leak(fake.workspace, 'a.env', 1, 'aws-access-token')]), code: 1 }]);
    const verdict = await gate.check();
    assert.equal(verdict.status, 'findings');
    assert.equal(blockReason(verdict), undefined);
    if (verdict.status === 'findings') assert.match(findingsMessage(verdict.findings, false), /not blocked/);
  });

  it('lets the deploy go when gitleaks is missing, warning once', { skip: SKIP_POSIX_ONLY }, async () => {
    const { gate, missing } = setup({}, []);
    const first = await gate.check();
    const second = await gate.check();
    assert.deepEqual(first, { status: 'missing' });
    assert.deepEqual(second, { status: 'missing' });
    assert.equal(blockReason(first), undefined);
    assert.equal(missing(), 1);
  });

  it('blocks when gitleaks fails, since the gate cannot say the workspace is clean', { skip: SKIP_POSIX_ONLY }, async () => {
    const { fake, gate } = setup();
    fake.setRules([{ when: 'gitleaks detect', stderr: 'bad config', code: 126 }]);
    const verdict = await gate.check();
    assert.equal(verdict.status, 'error');
    assert.match(blockReason(verdict)!, /could not finish [(]gitleaks failed [(]exit 126[)]: bad config[)]/);
    fake.setRules([{ when: 'gitleaks detect', code: 1 }]);
    assert.equal((await gate.check()).status, 'error', 'exit 1 with no report is never clean');
  });

  it('stops a scan that takes too long', { skip: SKIP_POSIX_ONLY, timeout: 20_000 }, async () => {
    const { fake, gate } = setup({ timeout_seconds: 5 });
    fake.setRules([{ when: 'gitleaks detect', sleepMs: 15_000 }]);
    const verdict = await gate.check();
    assert.equal(verdict.status, 'error');
    assert.match(blockReason(verdict)!, /did not finish within 5 seconds/);
  });

  it('lists at most ten findings', () => {
    const many = Array.from({ length: 13 }, (_, i) => ({ file: 'f' + i, line: i, rule: 'r' }));
    const text = findingsMessage(many, true);
    assert.match(text, /and 3 more/);
    assert.ok(!text.includes('f12:'));
  });
});
