import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { CloneTester, RecordedRequestSchema, freeLoopbackPort, loadRecordedRequests, replayRequests } from './clone-test';
import { SandboxConfigSchema } from './safe-config';
import { SafeExecution } from './safe-execution';
import { SelfHealingLoop } from './self-heal';
import type { Executor } from './executor';
import type { Supervisor } from './supervisor';
import { FakeExecutor, FakeSupervisor, NL, baseConfig } from './safe-fixtures.helper.test';

let workspace: string;

const SERVER = [
  "const http = require('http');",
  "const status = require('./status.js');",
  'http.createServer((req, res) => {',
  "  res.statusCode = req.url === '/health' ? status() : 404;",
  "  res.end('ok');",
  '}).listen(Number(process.env.PORT), process.env.HOST);',
].join(NL) + NL;
// The bug throws a TypeError the service logs (and answers 500): its stack names the file to fix.
const BROKEN = "module.exports = () => { try { const db = null; db.ready(); } catch (e) { console.error(e.stack); } return 500; };" + NL;
const FIXED = 'module.exports = () => 200;' + NL;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-clone-')));
  fs.writeFileSync(path.join(workspace, 'server.js'), SERVER);
  fs.writeFileSync(path.join(workspace, 'status.js'), BROKEN);
  fs.mkdirSync(path.join(workspace, '.vigyl', 'requests'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.vigyl', 'requests', 'api.json'), JSON.stringify({ requests: [{ method: 'GET', path: '/health', status: 200, contains: 'ok' }] }));
  fs.writeFileSync(path.join(workspace, '.vigyl', 'catalog.json'), JSON.stringify({
    services: [{ name: 'api', tier: 1, test: { command: 'node server.js', requests: '.vigyl/requests/api.json', ready_seconds: 15 } }],
  }));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('recorded requests', () => {
  it('replays method, path and expected status against a loopback server', async () => {
    const server = http.createServer((req, res) => {
      res.statusCode = req.url === '/ok' ? 200 : 503;
      res.end(req.method === 'POST' ? 'created' : 'fine');
    });
    const port = await freeLoopbackPort();
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    try {
      const result = await replayRequests(port, [
        { method: 'GET', path: '/ok', status: 200, contains: 'fine' },
        { method: 'POST', path: '/ok', status: 200, body: '{}', contains: 'created' },
        { method: 'GET', path: '/down', status: 200 },
      ]);
      assert.equal(result.total, 3);
      assert.equal(result.passed, 2);
      assert.match(result.failures[0] ?? '', /503, expected 200/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('refuses a path that would leave the copy', () => {
    assert.equal(RecordedRequestSchema.safeParse({ path: '//evil.example/x', status: 200 }).success, false);
    assert.equal(RecordedRequestSchema.safeParse({ path: 'http://evil.example/', status: 200 }).success, false);
    assert.equal(RecordedRequestSchema.safeParse({ path: '/x', status: 200 }).success, true);
  });

  it('reads the file only from inside the workspace', () => {
    assert.equal(typeof loadRecordedRequests(workspace, '../outside.json'), 'string');
    const loaded = loadRecordedRequests(workspace, '.vigyl/requests/api.json');
    assert.ok(Array.isArray(loaded) && loaded.length === 1);
  });
});

describe('clone-and-test', { skip: process.platform === 'win32' }, () => {
  const sandbox = SandboxConfigSchema.parse({ mode: 'copy' });
  const requests = [{ method: 'GET' as const, path: '/health', status: 200, contains: 'ok' }];
  const test = { command: 'node server.js', ready_seconds: 15 };

  it('the copy fails the recorded requests with the bug and passes with the fix; the workspace is untouched', async () => {
    const tester = new CloneTester({ workspaceRoot: workspace, test, sandbox, requests });
    const broken = await tester.verify([]);
    assert.equal(broken.passed, false, broken.output);
    assert.equal(broken.replay?.passed, 0);
    assert.match(broken.output, /500, expected 200/);
    // The service's own output names the file, mapped back to the workspace.
    assert.match(broken.output, new RegExp(path.join(workspace, 'status.js').split('/').join('[/]')));
    const fixed = await tester.verify([{ relativePath: 'status.js', contents: FIXED }]);
    assert.equal(fixed.passed, true, fixed.output);
    assert.equal(fixed.replay?.passed, 1);
    assert.equal(fs.readFileSync(path.join(workspace, 'status.js'), 'utf-8'), BROKEN);
  });

  it('a service that never opens its port fails, it is not waited on forever', async () => {
    const tester = new CloneTester({ workspaceRoot: workspace, test: { command: 'node -e "setTimeout(function () {}, 60000)"', ready_seconds: 1 }, sandbox, requests });
    const run = await tester.verify([]);
    assert.equal(run.passed, false);
    assert.match(run.output, /did not open port/);
  });

  it('recorded requests are refused, not skipped, in a docker sandbox', async () => {
    const tester = new CloneTester({ workspaceRoot: workspace, test, sandbox: SandboxConfigSchema.parse({ mode: 'docker' }), requests });
    const run = await tester.verify([]);
    assert.match(run.unavailable ?? '', /need self_heal.sandbox.mode "copy"/);
  });

  it('/clonetest finds a fix in a copy, and only an approval applies it to the real one', async () => {
    const supervisor = new FakeSupervisor([{ filePath: 'status.js', contents: FIXED, explanation: 'return 200' }]);
    const executor = new FakeExecutor(workspace);
    const config = baseConfig(workspace);
    const heal = new SelfHealingLoop(executor as unknown as Executor, supervisor as unknown as Supervisor, config);
    const service = new SafeExecution({
      config,
      workspaceRoot: workspace,
      runbooks: {} as never,
      workflows: {} as never,
      selfHeal: () => heal,
      runTool: async () => ({ status: 'tool_result', tool: '', description: '', text: '', isError: false }),
      findTool: () => undefined,
      callToolRaw: async () => ({ text: '', isError: true }),
      requestCommandApproval: () => ({}) as never,
      checkPatch: () => undefined,
      alert: () => undefined,
      killRunning: () => undefined,
      charge: () => undefined,
      timeoutSeconds: 300,
    });
    const asked = await service.handle('/clonetest api', { owner: 7, onProgress: () => undefined });
    assert.equal(asked.status, 'approval_required', JSON.stringify(asked));
    assert.ok(asked.status === 'approval_required' && asked.reasons[0]?.startsWith('apply to the real one'));
    assert.equal(executor.commands.length, 0, 'nothing ran in the real workspace');
    assert.equal(fs.readFileSync(path.join(workspace, 'status.js'), 'utf-8'), BROKEN);
    const applied = await service.approve(asked.status === 'approval_required' ? asked.approvalId : '', 7, () => undefined);
    assert.equal(applied?.status, 'tool_result');
    assert.equal(fs.readFileSync(path.join(workspace, 'status.js'), 'utf-8'), FIXED);
    // And it can be undone.
    assert.match(applied?.status === 'tool_result' ? applied.text : '', /Undo: [/]undo cp-/);
  });
});
