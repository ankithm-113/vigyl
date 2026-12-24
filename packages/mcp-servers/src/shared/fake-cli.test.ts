/**
 * Fake helm / terraform / pulumi / docker executables for the CLI server tests,
 * plus tests of the shared workspace-cli helpers themselves.
 *
 * Each fake is a small node script with a shebang naming this node, placed in a
 * temp bin directory that is the whole PATH. It records its argv, cwd and a few
 * environment variables to a log, and answers from a rule list. The workspace
 * directory name holds spaces and shell syntax, so an argument that went
 * through a shell would come out split or would run something.
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';

import { FENCE_CLOSE, FENCE_OPEN } from './untrusted';
import {
  PreviewStore,
  childEnv,
  confinePath,
  isPreviewId,
  isSafeName,
  redactByKey,
  runCli,
  sha256Tree,
} from './workspace-cli';

const NL = String.fromCharCode(10);

export const SKIP_POSIX_ONLY = process.platform === 'win32' ? 'fake executables use a shebang' : false;

export interface Rule {
  /** Matches when the args, joined with single spaces, start with this. */
  when: string;
  stdout?: string;
  stderr?: string;
  code?: number;
  sleepMs?: number;
  /** Write a file at the path given by a -out= argument (terraform plan). */
  writeOut?: string;
}

export interface Call {
  bin: string;
  args: string[];
  cwd: string;
  env: Record<string, string | null>;
}

export const RECORDED_ENV = ['OPENAI_API_KEY', 'VIGYL_LICENSE_KEY', 'VIGYL_WORKSPACE', 'TF_WORKSPACE', 'TF_IN_AUTOMATION', 'TF_INPUT', 'DOCKER_HOST', 'KUBECONFIG'];

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function script(name: string): string {
  const lines = [
    '#!' + process.execPath,
    "const fs = require('fs');",
    'const NL = String.fromCharCode(10);',
    'const args = process.argv.slice(2);',
    'const env = {};',
    'for (const n of ' + JSON.stringify(RECORDED_ENV) + ') env[n] = process.env[n] === undefined ? null : process.env[n];',
    'fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ bin: ' + JSON.stringify(name) + ', args, cwd: process.cwd(), env }) + NL);',
    "const rules = JSON.parse(fs.readFileSync(process.env.FAKE_SPEC, 'utf8'));",
    "const joined = args.join(' ');",
    "const rule = rules.find((r) => joined.startsWith(r.when)) || { stderr: 'no rule for ' + joined, code: 9 };",
    'const finish = () => {',
    "  if (rule.writeOut) { const out = args.find((a) => a.startsWith('-out=')); if (out) fs.writeFileSync(out.slice(5), rule.writeOut); }",
    '  if (rule.stdout) process.stdout.write(rule.stdout);',
    '  if (rule.stderr) process.stderr.write(rule.stderr);',
    '  process.exitCode = rule.code || 0;',
    '};',
    'if (rule.sleepMs) setTimeout(finish, rule.sleepMs); else finish();',
  ];
  return lines.join(NL) + NL;
}

export interface FakeCli {
  root: string;
  workspace: string;
  bin: string;
  env: NodeJS.ProcessEnv;
  setRules(rules: Rule[]): void;
  calls(): Call[];
  clear(): void;
}

export function fakeCli(names: readonly string[]): FakeCli {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-m11-iac-')));
  roots.push(root);
  const bin = path.join(root, 'bin');
  const workspace = path.join(root, 'ws $(touch pwned); x & y');
  fs.mkdirSync(bin);
  fs.mkdirSync(workspace);
  for (const name of names) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, script(name));
    fs.chmodSync(file, 0o755);
  }
  const log = path.join(root, 'calls.jsonl');
  const spec = path.join(root, 'rules.json');
  fs.writeFileSync(spec, '[]');
  const env: NodeJS.ProcessEnv = {
    PATH: bin,
    VIGYL_WORKSPACE: workspace,
    FAKE_LOG: log,
    FAKE_SPEC: spec,
    // Placeholders, not real keys: the child must never see them.
    OPENAI_API_KEY: 'placeholder-model-key',
    VIGYL_LICENSE_KEY: 'placeholder-licence',
    KUBECONFIG: path.join(root, 'kubeconfig'),
  };
  return {
    root,
    workspace,
    bin,
    env,
    setRules: (rules) => fs.writeFileSync(spec, JSON.stringify(rules)),
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split(NL).filter((l) => l !== '').map((l) => JSON.parse(l) as Call) : []),
    clear: () => fs.rmSync(log, { force: true }),
  };
}

export type Result = { content: Array<{ text: string }>; isError?: boolean };

export interface Captured {
  config: { description: string; annotations?: Record<string, unknown>; inputSchema: Record<string, unknown> };
  call: (args: unknown) => Promise<Result>;
}

export function captureTools(register: (server: never) => void): Map<string, Captured> {
  const tools = new Map<string, Captured>();
  const fakeServer = {
    registerTool(name: string, config: Captured['config'], call: Captured['call']) {
      tools.set(name, { config, call });
    },
  };
  register(fakeServer as never);
  return tools;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed JSON, checked field by field in the tests
export function payload(result: Result): any {
  assert.equal(result.isError, undefined, result.content[0]?.text);
  const text = result.content[0]!.text;
  assert.ok(text.startsWith(FENCE_OPEN));
  assert.ok(text.endsWith(FENCE_CLOSE));
  const body = text.split(NL).slice(2, -1).join(NL);
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

export function errorText(result: Result): string {
  assert.equal(result.isError, true, 'expected an error, got: ' + result.content[0]?.text);
  return result.content[0]!.text;
}

/** The shell-syntax workspace name must never have run anything. */
export function assertNoShell(fake: FakeCli): void {
  assert.equal(fs.existsSync(path.join(fake.root, 'pwned')), false);
  assert.equal(fs.existsSync(path.join(fake.workspace, 'pwned')), false);
  assert.equal(fs.existsSync(path.join(process.cwd(), 'pwned')), false);
}

describe('workspace-cli', () => {
  it('confines paths to the workspace, through symlinks too', () => {
    const fake = fakeCli([]);
    fs.mkdirSync(path.join(fake.workspace, 'app'));
    fs.mkdirSync(path.join(fake.root, 'outside'));
    fs.symlinkSync(path.join(fake.root, 'outside'), path.join(fake.workspace, 'link'));
    assert.equal(confinePath(fake.workspace, 'app', 'dir', 'dir'), path.join(fake.workspace, 'app'));
    assert.equal(confinePath(fake.workspace, '.', 'dir', 'dir'), fake.workspace);
    assert.throws(() => confinePath(fake.workspace, '../outside', 'dir', 'dir'), /outside the workspace/);
    assert.throws(() => confinePath(fake.workspace, path.join(fake.root, 'outside'), 'dir', 'dir'), /outside the workspace/);
    assert.throws(() => confinePath(fake.workspace, 'link', 'dir', 'dir'), /resolves elsewhere/);
    assert.throws(() => confinePath(fake.workspace, 'missing', 'dir', 'dir'), /does not exist/);
    assert.throws(() => confinePath(fake.workspace, 'a' + String.fromCharCode(0), 'dir', 'dir'), /not a usable path/);
  });

  it('keeps Vigyl keys out of the child environment', () => {
    const env = childEnv({ OPENAI_API_KEY: 'x', TELEGRAM_BOT_TOKEN: 'x', VIGYL_LICENSE_KEY: 'x', VIGYL_WORKSPACE: '/w', PATH: '/bin', AWS_PROFILE: 'p' }, { TF_INPUT: '0' });
    assert.deepEqual(env, { VIGYL_WORKSPACE: '/w', PATH: '/bin', AWS_PROFILE: 'p', TF_INPUT: '0' });
  });

  it('accepts only names that cannot be read as flags', () => {
    assert.equal(isSafeName('web-1', '-', 63), true);
    assert.equal(isSafeName('-n', '-', 63), false);
    assert.equal(isSafeName('.hidden', '.', 63), false);
    assert.equal(isSafeName('a b', '-', 63), false);
    assert.equal(isSafeName('a;b', '-', 63), false);
    assert.equal(isSafeName('a'.repeat(64), '-', 63), false);
  });

  it('redacts values by key name at any depth', () => {
    const out = redactByKey({ db: { password: 'p', host: 'h' }, apiKey: 'k', list: [{ authToken: 't', n: 1 }], replicas: 3 });
    assert.deepEqual(out, { db: { password: '[redacted]', host: 'h' }, apiKey: '[redacted]', list: [{ authToken: '[redacted]', n: 1 }], replicas: 3 });
  });

  it('uses each preview once and forgets expired ones', () => {
    let now = 1000;
    const store = new PreviewStore<string>(100, () => now);
    const id = store.put('a');
    assert.equal(isPreviewId(id), true);
    assert.equal(store.take(id), 'a');
    assert.equal(store.take(id), undefined);
    const old = store.put('b');
    now += 101;
    assert.equal(store.take(old), undefined);
  });

  it('hashes a directory tree by names and contents', () => {
    const fake = fakeCli([]);
    const dir = path.join(fake.workspace, 'chart');
    fs.mkdirSync(path.join(dir, 'templates'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Chart.yaml'), 'name: web');
    const first = sha256Tree(dir);
    assert.equal(sha256Tree(dir), first);
    fs.writeFileSync(path.join(dir, 'templates', 'x.yaml'), 'kind: Service');
    assert.notEqual(sha256Tree(dir), first);
  });

  it('runs without a shell, reports exit codes, and stops at the timeout', { skip: SKIP_POSIX_ONLY }, async () => {
    const fake = fakeCli(['tool']);
    fake.setRules([{ when: 'slow', sleepMs: 5000 }, { when: 'fail', stderr: 'bad', code: 3 }, { when: '', stdout: 'ok' }]);
    const env = childEnv(fake.env);
    const ok = await runCli('tool', ['$(touch pwned)', 'a b'], { cwd: fake.workspace, env, timeoutMs: 5000 });
    assert.deepEqual([ok.code, ok.stdout], [0, 'ok']);
    assert.deepEqual(fake.calls()[0]!.args, ['$(touch pwned)', 'a b']);
    assert.equal(fake.calls()[0]!.cwd, fake.workspace);
    const failed = await runCli('tool', ['fail'], { cwd: fake.workspace, env, timeoutMs: 5000 });
    assert.deepEqual([failed.code, failed.stderr], [3, 'bad']);
    const started = Date.now();
    await assert.rejects(runCli('tool', ['slow'], { cwd: fake.workspace, env, timeoutMs: 300 }), /did not finish within 1 seconds/);
    assert.ok(Date.now() - started < 3000);
    await assert.rejects(runCli('missing-tool', [], { cwd: fake.workspace, env, timeoutMs: 1000 }), /not installed/);
    assertNoShell(fake);
  });
});
