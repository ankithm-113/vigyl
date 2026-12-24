/**
 * The dependency assistant against a fake npm on PATH (a node script with a
 * shebang, so POSIX only) and a real git repository whose origin is a GitHub
 * URL that is never contacted: the pull request goes through a fake tool.
 */
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { DevWorkflowConfigSchema } from './dev-workflow-config';
import {
  changelogBreaking,
  checkOutdated,
  parseDepsCommand,
  planUpgrade,
  remoteRepo,
  runUpgrade,
  semverRisk,
  testCommand,
  type UpgradeContext,
} from './deps';
import type { McpTool, McpToolCall } from './mcp-guy';

const NL = String.fromCharCode(10);
const POSIX = process.platform === 'win32' ? 'the fake npm uses a shebang' : false;

/** A fake npm: outdated and view answer from FAKE_NPM_DIR, install edits package.json, test exits FAKE_NPM_TEST_CODE. */
const FAKE_NPM = [
  '#!' + process.execPath,
  "const fs = require('fs'); const path = require('path');",
  'const NL = String.fromCharCode(10);',
  'const dir = process.env.FAKE_NPM_DIR;',
  'const args = process.argv.slice(2);',
  "fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ args, cwd: process.cwd(), key: process.env.OPENAI_API_KEY || null }) + NL);",
  "if (args[0] === 'outdated') { process.stdout.write(fs.readFileSync(path.join(dir, 'outdated.json'), 'utf8')); process.exitCode = 1; }",
  "else if (args[0] === 'view') { process.stdout.write(JSON.stringify('# Changes' + NL + '## 2.0.0' + NL + '- BREAKING: pads on the right now' + NL + '## 1.3.0' + NL + '- faster')); }",
  "else if (args[0] === 'install') {",
  "  const spec = args[args.length - 1]; const at = spec.lastIndexOf('@'); const name = spec.slice(0, at); const version = spec.slice(at + 1);",
  "  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')); pkg.dependencies[name] = '^' + version;",
  "  fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + NL);",
  "  fs.writeFileSync('package-lock.json', JSON.stringify({ name: 'shop', lockfileVersion: 3, packages: { ['node_modules/' + name]: { version } } }, null, 2) + NL);",
  '}',
  "else if (args[0] === 'test') { process.exitCode = Number(process.env.FAKE_NPM_TEST_CODE || '0'); if (process.exitCode) process.stderr.write('1 test failed' + NL); }",
  'else { process.exitCode = 9; }',
  '',
].join(NL);

let root: string;
let workspace: string;
let npmDir: string;
let env: NodeJS.ProcessEnv;

function git(args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: workspace, encoding: 'utf8' }).trim();
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-deps-test-')));
  workspace = path.join(root, 'shop $(touch pwned)');
  npmDir = path.join(root, 'npm');
  const bin = path.join(root, 'bin');
  for (const dir of [workspace, npmDir, bin]) fs.mkdirSync(dir);
  if (POSIX === false) {
    fs.writeFileSync(path.join(bin, 'npm'), FAKE_NPM);
    fs.chmodSync(path.join(bin, 'npm'), 0o755);
  }
  fs.writeFileSync(path.join(npmDir, 'outdated.json'), JSON.stringify({
    'left-pad': { current: '1.3.0', wanted: '1.3.0', latest: '2.0.0' },
    tiny: { current: '1.2.3', wanted: '1.2.4', latest: '1.2.4' },
    zed: { current: '0.4.0', wanted: '0.4.0', latest: '0.5.0' },
  }));
  fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'shop', scripts: { test: 'node --test' }, dependencies: { 'left-pad': '^1.3.0' } }, null, 2) + NL);
  env = { PATH: bin + path.delimiter + (process.env.PATH ?? ''), FAKE_NPM_DIR: npmDir, OPENAI_API_KEY: 'placeholder-model-key', HOME: root };
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function npmCalls(): Array<{ args: string[]; cwd: string; key: string | null }> {
  const file = path.join(npmDir, 'calls.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(NL).filter(Boolean).map((l) => JSON.parse(l)) : [];
}

function repo(): void {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workspace });
  git(['add', 'package.json']);
  git(['commit', '-q', '-m', 'init']);
  git(['remote', 'add', 'origin', 'https://github.com/acme/shop.git']);
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
}

const PR_TOOL: McpTool = { name: 'create_pull_request', serverId: 'github', description: '', inputSchema: {}, readOnly: false, destructive: false };

function context(prCalls: McpToolCall[]): UpgradeContext {
  return {
    workspace,
    config: DevWorkflowConfigSchema.parse({}).deps,
    env,
    findTool: (name) => (name === 'create_pull_request' ? PR_TOOL : undefined),
    callTool: async (call) => {
      prCalls.push(call);
      return { text: '{"url": "https://github.com/acme/shop/pull/77"}', isError: false };
    },
    newId: () => 'abc123',
  };
}

describe('dependency risk', () => {
  it('rates semver steps and reads a BREAKING entry for the new version only', () => {
    assert.equal(semverRisk('1.3.0', '2.0.0').risk, 'high');
    assert.equal(semverRisk('0.4.0', '0.5.0').risk, 'high');
    assert.equal(semverRisk('1.2.0', '1.3.0').risk, 'medium');
    assert.equal(semverRisk('1.2.3', '1.2.4').risk, 'low');
    assert.equal(semverRisk('latest', '1.0.0').risk, 'medium');
    const log = '## 2.0.0' + NL + '- BREAKING: x' + NL + '## 1.3.0' + NL + '- y';
    assert.equal(changelogBreaking(log, '2.0.0'), true);
    assert.equal(changelogBreaking(log, '1.3.0'), false);
  });

  it('finds the test command: config, then AGENTS.md, then package.json', () => {
    assert.deepEqual(testCommand(workspace, 'make check'), { argv: ['make', 'check'], from: 'dev_workflow.deps.test_command' });
    assert.deepEqual(testCommand(workspace), { argv: ['npm', 'test'], from: 'package.json scripts.test' });
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), '# Notes' + NL + '- Test: `npx vitest run`' + NL);
    assert.deepEqual(testCommand(workspace), { argv: ['npx', 'vitest', 'run'], from: 'AGENTS.md' });
  });

  it('reads remotes and commands', () => {
    assert.deepEqual(remoteRepo('git@github.com:acme/shop.git'), { provider: 'github', repo: 'acme/shop' });
    assert.deepEqual(remoteRepo('https://gitlab.com/acme/sub/web.git'), { provider: 'gitlab', repo: 'acme/sub/web' });
    assert.equal(remoteRepo('https://evil.example/acme/shop.git'), undefined);
    assert.equal(remoteRepo('file:///tmp/x'), undefined);
    assert.deepEqual(parseDepsCommand('/deps upgrade @scope/pkg'), { action: 'upgrade', name: '@scope/pkg' });
    assert.equal(parseDepsCommand('/deps upgrade ../x')?.action, 'usage');
  });
});

describe('dependency check and upgrade', { skip: POSIX }, () => {
  it('lists outdated npm packages with a risk each, without Vigyl keys in the child', async () => {
    const result = await checkOutdated({ workspace, env });
    assert.deepEqual(result.deps.map((d) => d.name + ' ' + d.risk), ['left-pad high', 'zed high', 'tiny low']);
    assert.match(result.deps[0]!.note, /BREAKING entry for 2.0.0/);
    assert.ok(npmCalls().every((c) => c.key === null), 'OPENAI_API_KEY was withheld');
  });

  it('opens a pull request from a new vigyl/ branch only when the tests pass, never touching the checkout', async () => {
    repo();
    const prCalls: McpToolCall[] = [];
    const plan = await planUpgrade('left-pad', context(prCalls));
    assert.ok(typeof plan !== 'string', String(plan));
    assert.equal(plan.base, 'main');
    assert.equal(plan.branch, 'vigyl/deps-left-pad-2.0.0-abc123');
    const outcome = await runUpgrade(plan, context(prCalls));
    assert.equal(outcome.status, 'pr_opened', outcome.message);
    assert.equal(prCalls.length, 1);
    const args = prCalls[0]!.args as { owner: string; repo: string; base: string; head: string; from_sha: string; files: Array<{ path: string; content: string }> };
    assert.deepEqual([args.owner, args.repo, args.base, args.head], ['acme', 'shop', 'main', 'vigyl/deps-left-pad-2.0.0-abc123']);
    assert.equal(args.from_sha, git(['rev-parse', 'HEAD']));
    assert.deepEqual(args.files.map((f) => f.path), ['package.json', 'package-lock.json']);
    assert.match(args.files[0]!.content, /"left-pad": "[^]2.0.0"/);
    // The operator's checkout is untouched and the scratch worktree is gone.
    assert.match(fs.readFileSync(path.join(workspace, 'package.json'), 'utf8'), /"left-pad": "[^]1.3.0"/);
    assert.equal(git(['worktree', 'list']).split(NL).length, 1);
    assert.equal(fs.existsSync(path.join(workspace, 'pwned')), false);
    const install = npmCalls().find((c) => c.args[0] === 'install')!;
    assert.notEqual(install.cwd, workspace, 'installed in the scratch copy');
  });

  it('opens nothing when the tests fail', async () => {
    repo();
    env.FAKE_NPM_TEST_CODE = '1';
    const prCalls: McpToolCall[] = [];
    const plan = await planUpgrade('left-pad', context(prCalls));
    assert.ok(typeof plan !== 'string');
    const outcome = await runUpgrade(plan, context(prCalls));
    assert.equal(outcome.status, 'tests_failed');
    assert.match(outcome.message, /1 test failed/);
    assert.equal(prCalls.length, 0);
  });

  it('refuses to plan without a test command or a pushed branch', async () => {
    repo();
    const prCalls: McpToolCall[] = [];
    fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'shop', dependencies: { 'left-pad': '^1.3.0' } }));
    assert.match(String(await planUpgrade('left-pad', context(prCalls))), /no test command/);
    fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'shop', scripts: { test: 'node --test' }, dependencies: { 'left-pad': '^1.3.0' } }));
    git(['update-ref', '-d', 'refs/remotes/origin/main']);
    assert.match(String(await planUpgrade('left-pad', context(prCalls))), /push main first/);
    assert.match(String(await planUpgrade('not-outdated', context(prCalls))), /not an outdated npm dependency/);
  });
});
