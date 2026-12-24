/**
 * Fake operator tools (gitleaks, pg_restore, psql) for the Month 15 tests:
 * small node scripts with a shebang naming this node, in a temp bin
 * directory. Each records its argv, cwd and a few environment variables to a
 * log and answers from a JSON rule list. POSIX only, like the MCP fake CLIs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

const NL = String.fromCharCode(10);

export const SKIP_POSIX_ONLY = process.platform === 'win32' ? 'fake executables use a shebang' : false;

export interface FakeRule {
  /** Matches when the args, joined with single spaces, start with this. */
  when: string;
  stdout?: string;
  stderr?: string;
  code?: number;
  sleepMs?: number;
  /** Written to the path after --report-path (gitleaks). */
  report?: string;
}

export interface FakeCall {
  bin: string;
  args: string[];
  cwd: string;
  env: Record<string, string | null>;
}

const RECORDED = ['OPENAI_API_KEY', 'VIGYL_LICENSE_KEY', 'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGSSLMODE'];

function script(name: string): string {
  return [
    '#!' + process.execPath,
    "const fs = require('fs');",
    'const NL = String.fromCharCode(10);',
    'const args = process.argv.slice(2);',
    'const env = {};',
    'for (const n of ' + JSON.stringify(RECORDED) + ') env[n] = process.env[n] === undefined ? null : process.env[n];',
    'fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ bin: ' + JSON.stringify(name) + ', args, cwd: process.cwd(), env }) + NL);',
    "const rules = JSON.parse(fs.readFileSync(process.env.FAKE_SPEC, 'utf8'));",
    "const joined = [" + JSON.stringify(name) + ", ...args].join(' ');",
    "const rule = rules.find((r) => joined.startsWith(r.when)) || { stderr: 'no rule for ' + joined, code: 9 };",
    'const finish = () => {',
    "  if (rule.report !== undefined) { const i = args.indexOf('--report-path'); if (i !== -1) fs.writeFileSync(args[i + 1], rule.report); }",
    '  if (rule.stdout) process.stdout.write(rule.stdout);',
    '  if (rule.stderr) process.stderr.write(rule.stderr);',
    '  process.exitCode = rule.code || 0;',
    '};',
    'if (rule.sleepMs) setTimeout(finish, rule.sleepMs); else finish();',
  ].join(NL) + NL;
}

export interface FakeBin {
  root: string;
  workspace: string;
  bin: string;
  /** PATH is the fake bin only (plus node's own directory when asked). */
  env: NodeJS.ProcessEnv;
  setRules(rules: FakeRule[]): void;
  calls(): FakeCall[];
  clear(): void;
  cleanup(): void;
}

/** Rules match "<bin> <args...>", so one rule list serves several tools. */
export function fakeBin(names: readonly string[]): FakeBin {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-m15-sec-')));
  const bin = path.join(root, 'bin');
  const workspace = path.join(root, 'ws $(touch pwned); x');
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
    FAKE_LOG: log,
    FAKE_SPEC: spec,
    // Placeholders, not keys: the child must never see them.
    OPENAI_API_KEY: 'placeholder-model-key',
    VIGYL_LICENSE_KEY: 'placeholder-licence',
  };
  return {
    root,
    workspace,
    bin,
    env,
    setRules: (rules) => fs.writeFileSync(spec, JSON.stringify(rules)),
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split(NL).filter((l) => l !== '').map((l) => JSON.parse(l) as FakeCall) : []),
    clear: () => fs.rmSync(log, { force: true }),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

describe('fake bin helper', () => {
  it('records argv and answers from its rules', { skip: SKIP_POSIX_ONLY }, () => {
    const fake = fakeBin(['tool']);
    try {
      fake.setRules([{ when: 'tool hello', stdout: 'hi' }]);
      const out = execFileSync('tool', ['hello', 'a b'], { env: fake.env, cwd: fake.workspace, encoding: 'utf8' });
      assert.equal(out, 'hi');
      assert.deepEqual(fake.calls()[0]!.args, ['hello', 'a b']);
      assert.equal(fake.calls()[0]!.cwd, fake.workspace);
    } finally {
      fake.cleanup();
    }
  });
});
