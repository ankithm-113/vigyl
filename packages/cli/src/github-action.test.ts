/**
 * The GitHub Action (action/ at the repository root), run for real under bash
 * with a fake curl and a fake npx on PATH. Nothing reaches the network.
 *
 * What these hold: inputs are refused before anything runs; the key is masked,
 * never printed and never on a command line; the only requests are POST
 * /v1/commands and GET /v1/commands/<id>; approval_required is reported as
 * waiting for a person; command output cannot issue workflow commands.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const NL = String.fromCharCode(10);
const isWindows = process.platform === 'win32';

function repoRoot(): string {
  let dir = __dirname;
  for (;;) {
    if (fs.existsSync(path.join(dir, 'action', 'action.yml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('action/action.yml not found above ' + __dirname);
    dir = parent;
  }
}

const ROOT = repoRoot();
const ACTION = path.join(ROOT, 'action');
const SCRIPT = path.join(ACTION, 'vigyl-action.sh');
// Built here, never written out as one literal.
const KEY = ['vgk', 'Q'.repeat(20) + 'r'.repeat(23)].join('_');

const FAKE_CURL = [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  'const NL = String.fromCharCode(10);',
  'const args = process.argv.slice(2);',
  "let stdin = ''; try { stdin = fs.readFileSync(0, 'utf8'); } catch {}",
  'const log = process.env.FAKE_LOG;',
  "const queue = JSON.parse(fs.readFileSync(process.env.FAKE_RESPONSES, 'utf8'));",
  "const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split(NL).filter(Boolean).length : 0;",
  'const answer = queue[Math.min(calls, queue.length - 1)];',
  "let out; let data; let method = 'GET';",
  'for (let i = 0; i < args.length; i++) {',
  "  if (args[i] === '--output') out = args[++i];",
  "  else if (args[i] === '--data-binary') data = fs.readFileSync(args[++i].slice(1), 'utf8');",
  "  else if (args[i] === '-X') method = args[++i];",
  '}',
  'const url = args[args.length - 1];',
  'fs.appendFileSync(log, JSON.stringify({ args, stdin, method, url, data }) + NL);',
  'if (answer.fail) process.exit(7);',
  'fs.writeFileSync(out, JSON.stringify(answer.body));',
  'process.stdout.write(String(answer.code));',
  '',
].join(NL);

const FAKE_NPX = [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  'const NL = String.fromCharCode(10);',
  'const args = process.argv.slice(2);',
  'fs.appendFileSync(process.env.FAKE_NPX_LOG, JSON.stringify(args) + NL);',
  "if (args.includes('analyze')) { process.stdout.write(process.env.FAKE_ANALYZE || '{}'); process.exit(Number(process.env.FAKE_ANALYZE_EXIT || '0')); }",
  "process.stdout.write(process.env.FAKE_DOCTOR || 'PTY support  pass');",
  "process.exit(Number(process.env.FAKE_NPX_EXIT || '0'));",
  '',
].join(NL);

interface Call { args: string[]; stdin: string; method: string; url: string; data?: string }
interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  outputs: Record<string, string>;
  summary: string;
  calls: Call[];
  npx: string[][];
}

let dir = '';
let bin = '';

function run(env: Record<string, string>, responses: unknown[] = []): Run {
  const id = String(Math.random()).slice(2);
  const files = {
    output: path.join(dir, 'out-' + id),
    summary: path.join(dir, 'sum-' + id),
    log: path.join(dir, 'curl-' + id),
    npx: path.join(dir, 'npx-' + id),
    responses: path.join(dir, 'resp-' + id),
  };
  fs.writeFileSync(files.responses, JSON.stringify(responses));
  const result = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: bin + path.delimiter + path.dirname(process.execPath) + path.delimiter + (process.env['PATH'] ?? ''),
      HOME: dir,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: files.output,
      GITHUB_STEP_SUMMARY: files.summary,
      FAKE_LOG: files.log,
      FAKE_NPX_LOG: files.npx,
      FAKE_RESPONSES: files.responses,
      VIGYL_POLL_SECONDS: '0',
      ...env,
    },
  });
  const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  const outputs: Record<string, string> = {};
  for (const line of read(files.output).split(NL)) {
    const eq = line.indexOf('=');
    if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  const lines = (file: string): string[] => read(file).split(NL).filter((line) => line !== '');
  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    outputs,
    summary: read(files.summary),
    calls: lines(files.log).map((line) => JSON.parse(line) as Call),
    npx: lines(files.npx).map((line) => JSON.parse(line) as string[]),
  };
}

function heal(extra: Record<string, string> = {}): Record<string, string> {
  return {
    VIGYL_MODE: 'heal',
    VIGYL_API_URL: 'https://vigyl.example.test',
    VIGYL_API_KEY: KEY,
    VIGYL_COMMAND: 'run the tests',
    ...extra,
  };
}

/** The key appears in the log only on the ::add-mask:: line, and nowhere on curl's command line. */
function assertKeyKept(result: Run): void {
  const printed = (result.stdout + result.stderr).split(NL).filter((line) => line.includes(KEY));
  assert.ok(printed.every((line) => line === '::add-mask::' + KEY), 'key printed: ' + printed.length);
  assert.ok(!result.summary.includes(KEY));
  for (const call of result.calls) {
    assert.ok(!call.args.join(' ').includes(KEY), 'key on the command line');
    assert.equal(call.stdin, 'header = "Authorization: Bearer ' + KEY + '"');
  }
}

describe('GitHub Action (bash, fakes)', { skip: isWindows ? 'bash action, POSIX runners only' : false }, () => {
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-action-test-'));
    bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'curl'), FAKE_CURL, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'npx'), FAKE_NPX, { mode: 0o755 });
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  describe('heal', () => {
    it('posts only {"command"} to /v1/commands and reports a finished run', () => {
      const result = run(heal(), [
        { code: 200, body: { id: 'cmd_AAAAAAAAAAAAAAAA', status: 'completed', success: true, request: 'run the tests', command: 'npm test', exitCode: 0, output: 'all green' } },
      ]);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.equal(result.calls.length, 1);
      const call = result.calls[0]!;
      assert.equal(call.method, 'POST');
      assert.equal(call.url, 'https://vigyl.example.test/v1/commands');
      assert.deepEqual(JSON.parse(call.data ?? ''), { command: 'run the tests' });
      assert.ok(call.args.includes('=https'), 'curl limited to https');
      assert.equal(result.outputs['status'], 'completed');
      assert.equal(result.outputs['command-id'], 'cmd_AAAAAAAAAAAAAAAA');
      assert.equal(result.outputs['http-status'], '200');
      assert.match(result.summary, /all green/);
      assertKeyKept(result);
    });

    it('reports approval_required as waiting for a person, and only ever polls', () => {
      const waiting = {
        id: 'cmd_BBBBBBBBBBBBBBBB',
        status: 'approval_required',
        approvalId: 'apr_1',
        request: 'restart nginx',
        approval: { command: 'sudo systemctl restart nginx', reasons: ['restarts a service'], isDestructive: false, expiresAt: '2026-12-25T10:05:00.000Z' },
        message: 'This command needs a person to approve it.',
      };
      const result = run(heal({ VIGYL_COMMAND: 'restart nginx', VIGYL_WAIT_SECONDS: '1' }), [
        { code: 202, body: waiting },
        { code: 200, body: waiting },
      ]);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.equal(result.outputs['status'], 'approval_required');
      assert.equal(result.outputs['approval-id'], 'apr_1');
      assert.match(result.stdout, /::notice title=Vigyl::Waiting for a person: approve or deny it on your phone or Telegram/);
      assert.match(result.summary, /Waiting for a person/);
      assert.match(result.summary, /cannot approve/);
      assert.ok(result.calls.length >= 2, 'polled at least once');
      assert.equal(result.calls[0]!.method, 'POST');
      for (const call of result.calls.slice(1)) {
        assert.equal(call.method, 'GET');
        assert.equal(call.url, 'https://vigyl.example.test/v1/commands/cmd_BBBBBBBBBBBBBBBB');
        assert.equal(call.data, undefined);
      }
      for (const call of result.calls) assert.ok(!call.url.toLowerCase().includes('approv'));
      assertKeyKept(result);
    });

    it('turns a later result into the outcome when a person approves while it waits', () => {
      const result = run(heal({ VIGYL_WAIT_SECONDS: '5' }), [
        { code: 202, body: { id: 'cmd_CCCCCCCCCCCCCCCC', status: 'approval_required', approvalId: 'apr_2' } },
        { code: 200, body: { id: 'cmd_CCCCCCCCCCCCCCCC', status: 'completed', success: true, approvalId: 'apr_2' } },
      ]);
      assert.equal(result.code, 0);
      assert.equal(result.outputs['status'], 'completed');
      assert.equal(result.calls.length, 2);
    });

    it('fails on denied, rejected and server errors', () => {
      for (const [code, body] of [
        [200, { id: 'cmd_DDDDDDDDDDDDDDDD', status: 'denied', message: 'A person denied this command. Nothing was run.' }],
        [422, { id: 'cmd_DDDDDDDDDDDDDDDD', status: 'rejected', reason: 'policy' }],
        [401, { error: 'unauthorized', message: 'Missing or invalid API key.' }],
        [200, { id: 'cmd_DDDDDDDDDDDDDDDD', status: 'failed', success: false, exitCode: 1 }],
      ] as const) {
        const result = run(heal(), [{ code, body }]);
        assert.equal(result.code, 1, JSON.stringify(body));
        assert.match(result.stdout, /::error title=Vigyl::/);
        assertKeyKept(result);
      }
    });

    it('fails cleanly when the API cannot be reached', () => {
      const result = run(heal(), [{ fail: true }]);
      assert.equal(result.code, 1);
      assert.match(result.stdout, /Could not reach the Vigyl API/);
      assertKeyKept(result);
    });

    it('refuses plain http, odd URLs, bad keys and bad commands before any request', () => {
      const refused: Array<Record<string, string>> = [
        heal({ VIGYL_API_URL: 'http://vigyl.example.test' }),
        heal({ VIGYL_API_URL: 'https://user@vigyl.example.test' }),
        heal({ VIGYL_API_URL: 'https://vigyl.example.test/a b' }),
        heal({ VIGYL_API_URL: 'https://vigyl.example.test/?x=1' }),
        heal({ VIGYL_API_URL: '' }),
        heal({ VIGYL_API_KEY: '' }),
        heal({ VIGYL_API_KEY: 'not-a-key' }),
        heal({ VIGYL_API_KEY: KEY + NL + '::warning::injected' }),
        heal({ VIGYL_COMMAND: '' }),
        heal({ VIGYL_COMMAND: '   ' }),
        heal({ VIGYL_COMMAND: 'one' + NL + 'two' }),
        heal({ VIGYL_COMMAND: 'x'.repeat(2001) }),
        heal({ VIGYL_WAIT_SECONDS: '-1' }),
        heal({ VIGYL_WAIT_SECONDS: '3601' }),
        heal({ VIGYL_WAIT_SECONDS: '1; ls' }),
        { VIGYL_MODE: 'approve' },
      ];
      for (const env of refused) {
        const result = run(env, [{ code: 200, body: {} }]);
        assert.equal(result.code, 1, JSON.stringify(env));
        assert.equal(result.calls.length, 0, 'no request for ' + JSON.stringify(env));
        const printed = (result.stdout + result.stderr).split(NL).filter((line) => line.includes(KEY));
        assert.ok(printed.every((line) => line === '::add-mask::' + KEY), 'key echoed while refusing');
        // A value that is not a key is never echoed, not even to mask it.
        if (env['VIGYL_API_KEY'] !== KEY) assert.equal(printed.length, 0);
      }
    });

    it('accepts a base that already ends in /v1, with a trailing slash', () => {
      const result = run(heal({ VIGYL_API_URL: 'https://vigyl.example.test:8443/vigyl/v1/' }), [
        { code: 200, body: { id: 'cmd_EEEEEEEEEEEEEEEE', status: 'completed', success: true } },
      ]);
      assert.equal(result.code, 0);
      assert.equal(result.calls[0]!.url, 'https://vigyl.example.test:8443/vigyl/v1/commands');
    });

    it('does not let server values add outputs or break the summary fence', () => {
      const result = run(heal(), [
        {
          code: 200,
          body: {
            id: 'cmd_FFFFFFFFFFFFFFFF' + NL + 'status=completed',
            status: 'completed',
            success: true,
            output: '```' + NL + '::add-mask::x' + NL + '````',
          },
        },
      ]);
      assert.equal(result.outputs['command-id'], '');
      assert.ok(!result.stdout.includes('::add-mask::x'), 'server output printed to the log');
      assert.match(result.summary, /`````text/);
    });
  });

  describe('check', () => {
    it('runs the pinned CLI doctor through npx and summarises it', () => {
      const result = run({ VIGYL_MODE: 'check', VIGYL_VERSION: '1.3.0', VIGYL_DOCTOR: 'pty' });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.deepEqual(result.npx, [['--yes', '@vigylx/cli@1.3.0', 'doctor', '--pty']]);
      assert.equal(result.outputs['doctor-exit'], '0');
      assert.equal(result.outputs['status'], 'passed');
      assert.match(result.summary, /## Vigyl doctor/);
      assert.match(result.summary, /PTY support/);
    });

    it('maps the doctor input to flags and fails the step when doctor fails', () => {
      const offline = run({ VIGYL_MODE: 'check', VIGYL_VERSION: '1.3.0', VIGYL_DOCTOR: 'offline', FAKE_NPX_EXIT: '1' });
      assert.equal(offline.code, 1);
      assert.deepEqual(offline.npx, [['--yes', '@vigylx/cli@1.3.0', 'doctor', '--offline']]);
      assert.equal(offline.outputs['doctor-exit'], '1');
      const full = run({ VIGYL_MODE: 'check', VIGYL_VERSION: '1.3.0', VIGYL_DOCTOR: 'full' });
      assert.deepEqual(full.npx, [['--yes', '@vigylx/cli@1.3.0', 'doctor']]);
    });

    it('refuses version ranges, tags and unknown doctor modes without running npx', () => {
      const refused: Array<Record<string, string>> = [
        { VIGYL_VERSION: 'latest' },
        { VIGYL_VERSION: '^1.3.0' },
        { VIGYL_VERSION: '1.3' },
        { VIGYL_VERSION: '1.3.0 --registry=https://evil.example' },
        { VIGYL_VERSION: '1.3.0', VIGYL_DOCTOR: 'everything' },
        { VIGYL_VERSION: '1.3.0', VIGYL_FAILURE_LOG: '--help' },
        { VIGYL_VERSION: '1.3.0', VIGYL_FAILURE_LOG: path.join(os.tmpdir(), 'no-such-vigyl-log') },
      ];
      for (const env of refused) {
        const result = run({ VIGYL_MODE: 'check', ...env });
        assert.equal(result.code, 1, JSON.stringify(env));
        assert.equal(result.npx.length, 0, JSON.stringify(env));
      }
    });

    it('prints doctor output with workflow commands switched off', () => {
      const result = run({ VIGYL_MODE: 'check', VIGYL_VERSION: '1.3.0', FAKE_DOCTOR: 'ok' + NL + '::add-mask::oops' + NL + '::set-output name=status::forged' });
      const lines = result.stdout.split(NL);
      const start = lines.findIndex((line) => line.startsWith('::stop-commands::'));
      const token = (lines[start] ?? '').slice('::stop-commands::'.length);
      assert.ok(start >= 0 && token.length >= 16, 'stop-commands marker');
      const end = lines.indexOf('::' + token + '::');
      const inside = lines.indexOf('::add-mask::oops');
      assert.ok(start < inside && inside < end, 'doctor output sits between the markers');
      assert.equal(result.outputs['status'], 'passed');
    });

    it('analyses a failure log with vigyl analyze --json', () => {
      const log = path.join(dir, 'build.log');
      fs.writeFileSync(log, 'npm ERR! missing script: build' + NL);
      const analysis = {
        source: log, linesRead: 1, errorCount: 1, warningCount: 0, timeRange: null,
        summary: 'The build script is missing.',
        anomalies: [{ severity: 'high', description: 'missing | script', lines: [] }],
        suggestions: [{ fix: 'Add a build script', command: null }],
      };
      const result = run({ VIGYL_MODE: 'check', VIGYL_VERSION: '1.3.0', VIGYL_FAILURE_LOG: log, FAKE_ANALYZE: JSON.stringify(analysis) });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.deepEqual(result.npx[1], ['--yes', '@vigylx/cli@1.3.0', 'analyze', '--file=' + log, '--json']);
      assert.match(result.summary, /The build script is missing/);
      assert.match(result.summary, /missing &#124; script/);
      assert.equal(result.outputs['analyze-exit'], '0');
    });
  });
});

describe('action.yml', () => {
  // A Windows checkout may turn LF into CRLF; the checks are about content, not line endings.
  const text = fs.readFileSync(path.join(ACTION, 'action.yml'), 'utf8').split(String.fromCharCode(13)).join('');

  it('is a composite action whose run lines never contain an expression', () => {
    assert.match(text, /using: 'composite'/);
    const runLines = text.split(NL).filter((line) => line.trim().startsWith('run:'));
    assert.ok(runLines.length > 0);
    for (const line of runLines) assert.ok(!line.includes('${{'), line);
  });

  it('pins every third-party action by full commit SHA (there are none today)', () => {
    const uses = text.split(NL).filter((line) => line.trim().startsWith('uses:') || line.trim().startsWith('- uses:'));
    for (const line of uses) assert.match(line, /@[0-9a-f]{40}( |$)/, line);
  });

  it('defaults to an exact CLI version, not a range', () => {
    const lines = text.split(NL);
    const start = lines.indexOf('  version:');
    assert.ok(start >= 0, 'a version input');
    const line = lines.slice(start + 1).find((candidate) => candidate.trim().startsWith('default:')) ?? '';
    assert.match(line, /^    default: '[0-9]+[.][0-9]+[.][0-9]+'$/);
  });
});
