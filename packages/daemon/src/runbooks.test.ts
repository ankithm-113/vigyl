import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  assessStep,
  classifyShellCommand,
  dryRun,
  formatDryRun,
  formatRunTranscript,
  loadRunbooks,
  matchRunbooks,
  parseAction,
  parseRunbook,
  parseRunbookCommand,
  runRunbook,
  runbooksDir,
  type ApprovalDecision,
  type RiskContext,
  type Runbook,
  type RunbookRunDeps,
  type StepApprovalRequest,
} from './runbooks';
import { SecurityLayer } from './security';
import type { McpTool, McpToolCall } from './mcp-guy';
import type { AuditInput } from './audit-log';

const NL = String.fromCharCode(10);
const BT = '`';

function doc(...body: string[]): string {
  return ['---', 'id: pg-pool', 'triggers: ["too many connections", "connection pool exhausted"]', 'owner: backend-team', '---', '# Pool exhausted', '', ...body].join(NL);
}

function parsed(text: string): Runbook {
  const result = parseRunbook(text);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.runbook;
}

function tool(name: string, opts: Partial<McpTool> = {}): McpTool {
  return { name, description: '', serverId: 'srv', inputSchema: {}, readOnly: false, destructive: false, ...opts };
}

const security = new SecurityLayer(os.tmpdir());

function context(tools: McpTool[] = [], triggers: string[] = []): RiskContext {
  return { findTool: (name) => tools.find((t) => t.name === name), triggers, security };
}

describe('parseRunbook', () => {
  it('reads front matter and tagged steps with MCP and shell actions', () => {
    const rb = parsed(doc(
      '1. [read] Count connections: ' + BT + 'pg_query {"sql":"SELECT count(*) FROM pg_stat_activity"}' + BT,
      'Some prose between steps is fine.',
      '2. [write] Restart the API: ' + BT + 'k8s_restart {"deployment":"api"}' + BT + ' <!-- HITL -->',
      '3. [destructive] Kill idle ones: ' + BT + 'psql -c "SELECT 1"' + BT,
    ));
    assert.equal(rb.id, 'pg-pool');
    assert.equal(rb.title, 'Pool exhausted');
    assert.equal(rb.owner, 'backend-team');
    assert.deepEqual(rb.triggers, ['too many connections', 'connection pool exhausted']);
    assert.equal(rb.steps.length, 3);
    assert.deepEqual(rb.steps[0]?.action, { kind: 'mcp', tool: 'pg_query', args: { sql: 'SELECT count(*) FROM pg_stat_activity' } });
    assert.equal(rb.steps[0]?.text, 'Count connections');
    assert.equal(rb.steps[1]?.tag, 'write');
    assert.deepEqual(rb.steps[2]?.action, { kind: 'shell', command: 'psql -c "SELECT 1"' });
    assert.equal(rb.steps[2]?.line, 11);
  });

  it('names the line of an untagged step, an unknown tag and a step with no action', () => {
    const result = parseRunbook(doc(
      '1. Check the disk: ' + BT + 'df -h' + BT,
      '2. [maybe] Something: ' + BT + 'uptime' + BT,
      '3. [read] Nothing to run here',
    ));
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.deepEqual(result.errors.map((e) => e.line), [8, 9, 10]);
    assert.match(result.errors[0]?.message ?? '', /no tag/);
    assert.match(result.errors[1]?.message ?? '', /unknown tag/);
    assert.match(result.errors[2]?.message ?? '', /no action/);
  });

  it('refuses MCP arguments that are not JSON, so a placeholder never reaches a shell', () => {
    const result = parseRunbook(doc('1. [write] Restart: ' + BT + 'k8s_restart {deployment}' + BT));
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.errors[0]?.message ?? '', /not valid JSON/);
    assert.ok('error' in parseAction('k8s_restart [1]') === false, 'a non-brace rest is a shell command');
    assert.ok('error' in parseAction('tool {"a": }'));
    assert.deepEqual(parseAction('tool {"a": [1]}'), { kind: 'mcp', tool: 'tool', args: { a: [1] } });
  });

  it('refuses unknown front matter keys, duplicates, bad ids, unclosed front matter and misnumbered steps', () => {
    const bad = (text: string): string => {
      const r = parseRunbook(text);
      assert.equal(r.ok, false);
      return r.ok ? '' : r.errors.map((e) => e.message).join(' | ');
    };
    assert.match(bad(['---', 'id: a', 'approve: false', '---', '1. [read] x: ' + BT + 'uptime' + BT].join(NL)), /unknown front matter key "approve"/);
    assert.match(bad(['---', 'id: a', 'id: b', '---', '1. [read] x: ' + BT + 'uptime' + BT].join(NL)), /given twice/);
    assert.match(bad(['---', 'id: Bad_ID', '---', '1. [read] x: ' + BT + 'uptime' + BT].join(NL)), /id must be/);
    assert.match(bad(['---', 'id: a', '1. [read] x: ' + BT + 'uptime' + BT].join(NL)), /never closed/);
    assert.match(bad(['id: a'].join(NL)), /front matter/);
    assert.match(bad(['---', 'id: a', '---', '1. [read] x: ' + BT + 'uptime' + BT, '3. [read] y: ' + BT + 'uptime' + BT].join(NL)), /expected 2/);
    assert.match(bad(['---', 'id: a', '---', 'no steps at all'].join(NL)), /no steps/);
    assert.match(bad(['---', 'id: a', '---', '1. [read] x: ' + BT + 'df' + BT + ' and ' + BT + 'du' + BT].join(NL)), /more than one/);
    assert.match(bad(['---', 'id: a', 'triggers: ["ab"]', '---', '1. [read] x: ' + BT + 'df' + BT].join(NL)), /each trigger/);
  });

  it('ignores numbered lines inside a fenced code block and accepts CRLF files', () => {
    const fence = BT + BT + BT;
    const text = ['---', 'id: crlf', '---', fence, '1. this is an example, not a step', fence, '1. [read] Uptime: ' + BT + 'uptime' + BT].join(String.fromCharCode(13) + NL);
    const rb = parsed(text);
    assert.equal(rb.steps.length, 1);
    assert.equal(rb.title, 'crlf');
  });
});

describe('effective risk', () => {
  it('a [read] tag on a tool that is not read-only becomes a write', () => {
    const rb = parsed(doc('1. [read] Restart: ' + BT + 'k8s_restart {"deployment":"api"}' + BT));
    const assessment = assessStep(rb.steps[0]!, context([tool('k8s_restart')]));
    assert.equal(assessment.risk, 'write');
    assert.match(assessment.reasons[0] ?? '', /tag can only raise/);
  });

  it('a tool that declares itself destructive is destructive whatever the tag', () => {
    const rb = parsed(doc('1. [write] Delete pod: ' + BT + 'k8s_delete_pod {"pod":"x"}' + BT));
    assert.equal(assessStep(rb.steps[0]!, context([tool('k8s_delete_pod', { destructive: true })])).risk, 'destructive');
  });

  it('a read-only tool stays read, unless an operator approval word matches its arguments', () => {
    const rb = parsed(doc('1. [read] Pods: ' + BT + 'k8s_get_pods {"namespace":"production"}' + BT));
    const ro = tool('k8s_get_pods', { readOnly: true });
    assert.equal(assessStep(rb.steps[0]!, context([ro])).risk, 'read');
    assert.equal(assessStep(rb.steps[0]!, context([ro], ['production'])).risk, 'write');
  });

  it('a tag is never lowered: [destructive] on a read-only tool stays destructive', () => {
    const rb = parsed(doc('1. [destructive] Pods: ' + BT + 'k8s_get_pods {}' + BT));
    assert.equal(assessStep(rb.steps[0]!, context([tool('k8s_get_pods', { readOnly: true })])).risk, 'destructive');
  });

  it('an always-approve tool is a write even if it claims read-only, and a missing tool cannot run', () => {
    const rb = parsed(doc('1. [read] Restart: ' + BT + 'k8s_restart {}' + BT));
    assert.equal(assessStep(rb.steps[0]!, context([tool('k8s_restart', { readOnly: true })])).risk, 'write');
    const missing = assessStep(rb.steps[0]!, context([]));
    assert.equal(missing.risk, 'write');
    assert.match(missing.unavailable ?? '', /not a connected MCP tool/);
  });

  it('shell commands: read-only list, writes, destructive words and the blocklist', () => {
    assert.equal(classifyShellCommand('df -h').risk, 'read');
    assert.equal(classifyShellCommand('ps aux | grep node | head -5').risk, 'read');
    assert.equal(classifyShellCommand('grep "a|b" /var/log/syslog').risk, 'read');
    assert.equal(classifyShellCommand('systemctl status nginx').risk, 'read');
    assert.equal(classifyShellCommand('systemctl restart nginx').risk, 'write');
    assert.equal(classifyShellCommand('systemctl stop nginx').risk, 'destructive');
    assert.equal(classifyShellCommand('df -h > /tmp/out').risk, 'write');
    assert.equal(classifyShellCommand('df -h; uptime').risk, 'write');
    assert.equal(classifyShellCommand('cat $(echo x)').risk, 'write');
    assert.equal(classifyShellCommand('FOO=1 df').risk, 'write');
    assert.equal(classifyShellCommand('find . -name x -delete').risk, 'write');
    assert.equal(classifyShellCommand('curl -sI http://127.0.0.1').risk, 'read');
    assert.equal(classifyShellCommand('curl -X POST http://127.0.0.1').risk, 'write');
    assert.equal(classifyShellCommand('kubectl get pods').risk, 'read');
    assert.equal(classifyShellCommand('kubectl delete pod x').risk, 'destructive');
    assert.equal(classifyShellCommand('rm -rf build').risk, 'destructive');
    assert.equal(classifyShellCommand('psql -c "DELETE FROM sessions"').risk, 'destructive');
    assert.equal(classifyShellCommand('npm test').risk, 'write');
    assert.equal(classifyShellCommand('docker system df').risk, 'read');
    assert.equal(classifyShellCommand('docker system prune -af').risk, 'destructive');

    const rb = parsed(doc('1. [read] Upgrade: ' + BT + 'sudo apt upgrade' + BT));
    assert.match(assessStep(rb.steps[0]!, context()).blocked ?? '', /blocked/i);
  });

  it('dry run shows every step with its effective risk and runs nothing', () => {
    const rb = parsed(doc(
      '1. [read] Disk: ' + BT + 'df -h' + BT,
      '2. [read] Restart: ' + BT + 'k8s_restart {"deployment":"api"}' + BT,
    ));
    const text = formatDryRun(rb, dryRun(rb, context([tool('k8s_restart')])));
    assert.match(text, /nothing is run/);
    assert.ok(text.includes('1. [read] Disk'));
    assert.match(text, /effective risk: read -> runs directly/);
    assert.match(text, /effective risk: write -> asks a person first/);
  });
});

interface Harness {
  deps: RunbookRunDeps;
  shell: string[];
  calls: McpToolCall[];
  asked: StepApprovalRequest[];
  audits: AuditInput[];
}

function harness(answers: ApprovalDecision[], options: { tools?: McpTool[]; failShell?: string } = {}): Harness {
  const h: Harness = { shell: [], calls: [], asked: [], audits: [], deps: undefined as unknown as RunbookRunDeps };
  h.deps = {
    ...context(options.tools ?? [tool('k8s_restart'), tool('pg_query', { readOnly: true })]),
    runShell: async (command) => {
      h.shell.push(command);
      return { exitCode: command === options.failShell ? 1 : 0, output: 'out of ' + command };
    },
    callTool: async (call) => {
      h.calls.push(call);
      return { isError: false, text: 'result of ' + call.tool };
    },
    requestApproval: async (request) => {
      h.asked.push(request);
      return answers.shift() ?? 'unavailable';
    },
    audit: (input) => h.audits.push(input),
    actor: 'tester',
  };
  return h;
}

const THREE = doc(
  '1. [read] Count: ' + BT + 'pg_query {"sql":"SELECT 1"}' + BT,
  '2. [write] Restart: ' + BT + 'k8s_restart {"deployment":"api"}' + BT,
  '3. [read] Disk: ' + BT + 'df -h' + BT,
);

describe('runRunbook', () => {
  it('runs read steps directly and asks for each write step', async () => {
    const h = harness(['approved']);
    const result = await runRunbook(parsed(THREE), h.deps);
    assert.equal(result.status, 'done');
    assert.equal(h.asked.length, 1);
    assert.equal(h.asked[0]?.step.n, 2);
    assert.deepEqual(h.calls.map((c) => c.tool), ['pg_query', 'k8s_restart']);
    assert.deepEqual(h.shell, ['df -h']);
    assert.equal(h.audits.length, 3, 'every step is audited');
    assert.ok(h.audits.every((a) => a.type === 'runbook_step' && a.outcome === 'success'));
  });

  it('stops at a denial and runs nothing after it', async () => {
    const h = harness(['denied']);
    const result = await runRunbook(parsed(THREE), h.deps);
    assert.equal(result.status, 'denied');
    assert.equal(result.at, 2);
    assert.deepEqual(h.calls.map((c) => c.tool), ['pg_query']);
    assert.deepEqual(h.shell, []);
    assert.equal(h.audits[1]?.outcome, 'denied');
    assert.match(formatRunTranscript(parsed(THREE), result), /1 later step[(]s[)] not run/);
  });

  it('stops when nobody can approve, and when the approval is left pending', async () => {
    const unanswered = harness(['unavailable']);
    assert.equal((await runRunbook(parsed(THREE), unanswered.deps)).status, 'unanswered');
    assert.equal(unanswered.calls.length, 1);

    const pending = harness(['pending']);
    const result = await runRunbook(parsed(THREE), pending.deps);
    assert.equal(result.status, 'pending');
    assert.equal(result.index, 1);
    assert.equal(pending.audits[1]?.outcome, 'pending');
  });

  it('resumes after an approval: only the claimed step is pre-approved', async () => {
    const rb = parsed(doc(
      '1. [write] One: ' + BT + 'k8s_restart {"n":1}' + BT,
      '2. [write] Two: ' + BT + 'k8s_restart {"n":2}' + BT,
    ));
    const h = harness(['pending']);
    const result = await runRunbook(rb, h.deps, { startAt: 0, approvedIndex: 0 });
    assert.equal(result.status, 'pending');
    assert.equal(result.at, 2, 'the second write still asks');
    assert.equal(h.calls.length, 1);
  });

  it('stops at the first failure', async () => {
    const rb = parsed(doc('1. [read] Disk: ' + BT + 'df -h' + BT, '2. [read] Up: ' + BT + 'uptime' + BT));
    const h = harness([], { failShell: 'df -h' });
    const result = await runRunbook(rb, h.deps);
    assert.equal(result.status, 'failed');
    assert.equal(result.at, 1);
    assert.deepEqual(h.shell, ['df -h']);
    assert.equal(h.audits[0]?.outcome, 'failure');
  });

  it('a blocked shell command stops the run before anything is asked or run', async () => {
    const rb = parsed(doc('1. [write] Root: ' + BT + 'sudo systemctl restart nginx' + BT));
    const h = harness(['approved']);
    const result = await runRunbook(rb, h.deps);
    assert.equal(result.status, 'blocked');
    assert.equal(h.asked.length, 0);
    assert.equal(h.shell.length, 0);
  });

  it('a step whose tool is not connected fails without asking', async () => {
    const rb = parsed(doc('1. [write] Scale: ' + BT + 'k8s_scale {"replicas":3}' + BT));
    const h = harness(['approved']);
    const result = await runRunbook(rb, h.deps);
    assert.equal(result.status, 'failed');
    assert.equal(h.asked.length, 0);
  });

  it('a [read] step on a writing tool is asked about (the tag never lowers the risk)', async () => {
    const rb = parsed(doc('1. [read] Restart: ' + BT + 'k8s_restart {}' + BT));
    const h = harness(['denied']);
    await runRunbook(rb, h.deps);
    assert.equal(h.asked.length, 1);
    assert.equal(h.asked[0]?.assessment.risk, 'write');
    assert.equal(h.calls.length, 0);
  });
});

describe('matching and the /runbook command', () => {
  it('matches triggers case-insensitively and only suggests', () => {
    const rb = parsed(THREE);
    assert.equal(matchRunbooks('FATAL: Too Many Connections for role app', [rb])[0]?.trigger, 'too many connections');
    assert.equal(matchRunbooks('disk is fine', [rb]).length, 0);
  });

  it('parses /runbook run, --dry-run, list and bad input', () => {
    assert.deepEqual(parseRunbookCommand('/runbook run pg-pool'), { action: 'run', id: 'pg-pool', dryRun: false });
    assert.deepEqual(parseRunbookCommand('/runbook run pg-pool --dry-run'), { action: 'run', id: 'pg-pool', dryRun: true });
    assert.deepEqual(parseRunbookCommand('/runbook list'), { action: 'list' });
    assert.equal(parseRunbookCommand('/runbook run ../etc')?.action, 'usage');
    assert.equal(parseRunbookCommand('/runbook')?.action, 'usage');
    assert.equal(parseRunbookCommand('run the runbook'), undefined);
  });
});

describe('loadRunbooks', () => {
  it('loads valid files by id and lists invalid ones with the reason', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-rb-'));
    try {
      const dir = runbooksDir(ws);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'a.md'), THREE, { mode: 0o600 });
      fs.writeFileSync(path.join(dir, 'b.md'), ['---', 'id: b', '---', '1. untagged: ' + BT + 'df' + BT].join(NL), { mode: 0o600 });
      fs.writeFileSync(path.join(dir, 'c.md'), THREE, { mode: 0o600 });
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored', { mode: 0o600 });
      const loaded = loadRunbooks(ws);
      assert.deepEqual([...loaded.runbooks.keys()], ['pg-pool']);
      assert.equal(loaded.skipped.length, 2);
      assert.match(loaded.skipped[0]?.reason ?? '', /line 4: step 1 has no tag/);
      assert.match(loaded.skipped[1]?.reason ?? '', /already used/);
      if (process.platform !== 'win32') {
        fs.chmodSync(path.join(dir, 'a.md'), 0o666);
        assert.match(loadRunbooks(ws).skipped[0]?.reason ?? '', /writable by group or others/);
      }
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('the sample runbooks in docs/runbooks', () => {
  it('all parse, and each step gets at least its tagged risk', () => {
    const dir = path.join(__dirname, '..', '..', '..', '..', 'docs', 'runbooks');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
    assert.equal(files.length, 4);
    for (const file of files) {
      const result = parseRunbook(fs.readFileSync(path.join(dir, file), 'utf-8'), file);
      assert.equal(result.ok, true, file + ': ' + (result.ok ? '' : JSON.stringify(result.errors)));
      if (!result.ok) continue;
      assert.ok(result.runbook.triggers.length > 0, file + ' has triggers');
      for (const step of result.runbook.steps) {
        const assessment = assessStep(step, context());
        assert.equal(assessment.blocked, undefined, file + ' step ' + step.n + ' is not blocked');
        if (step.action.kind === 'shell') {
          assert.equal(assessment.risk, step.tag, file + ' step ' + step.n + ': the tag matches the shell classification');
        }
      }
    }
  });
});
