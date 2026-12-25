import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema, readSchedules, workflowsDir, type McpTool } from '@vigylx/daemon';
import { scheduleAdd, scheduleDelete, workflowRun, workflowValidate, type AutomationHub } from './automation';
import { closedTerminal, setPromptTerminal } from '../prompt';

const NL = String.fromCharCode(10);
let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-auto-')));
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function loadConfig() {
  return VigylConfigSchema.parse({
    workspace_root: workspace,
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'unused' },
    billing: { url: 'https://billing.example' },
    hitl: { require_for: [] },
  });
}

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(NL);
}

const TOOLS: McpTool[] = [
  { name: 'ssl_check', description: '', serverId: 'ops', inputSchema: {}, readOnly: true, destructive: false },
  { name: 'k8s_restart', description: '', serverId: 'k8s', inputSchema: {}, readOnly: false, destructive: false },
];

function fakeHub(called: string[]): () => AutomationHub {
  return () => ({
    init: async () => undefined,
    close: async () => undefined,
    getToolManifest: () => TOOLS,
    callTool: async (name: string) => {
      called.push(name);
      return { content: [{ type: 'text', text: name + ' ok' }] };
    },
  }) as unknown as AutomationHub;
}

function writeWorkflow(name: string, raw: unknown): void {
  fs.mkdirSync(workflowsDir(workspace), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(workflowsDir(workspace), name + '.json'), JSON.stringify(raw), { mode: 0o600 });
}

describe('vigyl schedule', () => {
  it('adds with an exact cron, refuses a destructive request, deletes', (t) => {
    const out = output(t);
    assert.equal(scheduleAdd('delete the old backups', { cron: '0 2 * * *', tz: 'UTC' }, { loadConfig }), 1);
    assert.ok(out().includes('destructive'));
    assert.equal(scheduleAdd('show disk usage', { cron: '0 8 * * *', tz: 'UTC', owner: '9' }, { loadConfig }), 1, 'owner must be an allowed chat');
    assert.equal(scheduleAdd('show disk usage', { cron: '0 8 * * *', tz: 'UTC', owner: '1' }, { loadConfig }), 0);
    const [saved] = readSchedules(path.join(workspace, '.vigyl'));
    assert.equal(saved?.owner, 1);
    assert.equal(saved?.riskCeiling, 'write');
    assert.equal(scheduleDelete(saved?.id ?? '', { loadConfig }), 0);
    assert.equal(readSchedules(path.join(workspace, '.vigyl')).length, 0);
  });
});

describe('vigyl workflow', () => {
  it('validate refuses a destructive step', (t) => {
    output(t);
    writeWorkflow('bad', { name: 'bad', steps: [{ run: 'request', with: { text: 'wipe the cache' } }] });
    assert.equal(workflowValidate('bad', { loadConfig }), 1);
    writeWorkflow('good', { name: 'good', steps: [{ run: 'tool:ssl_check' }] });
    assert.equal(workflowValidate('good', { loadConfig }), 0);
  });

  it('run asks at the terminal for a write step, and a no stops it', async (t) => {
    output(t);
    writeWorkflow('restart', { name: 'restart', steps: [{ run: 'tool:ssl_check' }, { run: 'tool:k8s_restart' }] });
    const called: string[] = [];
    assert.equal(await workflowRun('restart', {}, { loadConfig, hub: fakeHub(called), confirm: async () => false }), 1);
    assert.deepEqual(called, ['ssl_check']);
    // A terminal whose stdin closes at the question: the write step does not run.
    const closed: string[] = [];
    setPromptTerminal(closedTerminal());
    try {
      assert.equal(await workflowRun('restart', {}, { loadConfig, hub: fakeHub(closed), isTTY: true }), 1);
    } finally {
      setPromptTerminal();
    }
    assert.deepEqual(closed, ['ssl_check']);
    const again: string[] = [];
    assert.equal(await workflowRun('restart', {}, { loadConfig, hub: fakeHub(again), confirm: async () => true }), 0);
    assert.deepEqual(again, ['ssl_check', 'k8s_restart']);
    const dry: string[] = [];
    assert.equal(await workflowRun('restart', { dryRun: true }, { loadConfig, hub: fakeHub(dry) }), 0);
    assert.deepEqual(dry, []);
  });
});
