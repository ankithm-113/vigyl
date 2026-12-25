import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema, agentFilePath, type AgentStep, type LlmProvider, type McpTool } from '@vigylx/daemon';
import { agentCreate, agentList, agentRemove, agentRun, agentShow, agentValidate, type AgentHub } from './agent';
import { closedTerminal, setPromptTerminal } from '../prompt';

let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-agent-')));
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function loadConfig() {
  return VigylConfigSchema.parse({
    workspace_root: workspace,
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'sk-test' },
    billing: { url: 'https://billing.example' },
  });
}

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(String.fromCharCode(10));
}

const TOOLS: McpTool[] = [
  { name: 'ci_status', description: 'CI state', serverId: 'github', inputSchema: {}, readOnly: true, destructive: false },
  { name: 'create_issue', description: 'Open an issue', serverId: 'github', inputSchema: {}, readOnly: false, destructive: false },
];

function fakeHub(called: string[]): () => AgentHub {
  return () => ({
    init: async () => undefined,
    close: async () => undefined,
    getToolManifest: () => TOOLS,
    callTool: async (name: string) => {
      called.push(name);
      return { content: [{ type: 'text', text: name + ' ok' }] };
    },
  });
}

function fakeLlm(script: AgentStep[]): LlmProvider {
  return {
    name: 'openai',
    model: 'gpt-4o-mini',
    structured: async () => ({ parsed: script.shift() as never, stopReason: 'stop', totalTokens: 1 }),
  };
}

const step = (overrides: Partial<AgentStep>): AgentStep => ({
  action: 'tool', toolName: '', argsJson: '{}', description: '', answer: '', ...overrides,
});

function writeAgent(name: string, tools: string[]): void {
  const file = agentFilePath(workspace, name);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ name, description: 'd', systemPrompt: 'p', tools }), { mode: 0o600 });
}

function billing() {
  const counts = { recorded: 0 };
  return {
    counts,
    billing: {
      init: async () => undefined,
      checkCommandAllowed: () => ({ allowed: true as const }),
      recordCommand: () => { counts.recorded++; },
    },
  };
}

describe('vigyl agent create, list, show, remove', () => {
  it('writes an owner-only template that loads, and never overwrites it', (t) => {
    const read = output(t);
    assert.equal(agentCreate('deploy-checker', { loadConfig }), 0);
    const file = agentFilePath(workspace, 'deploy-checker');
    const body = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
    assert.equal(body['name'], 'deploy-checker');
    assert.ok(Array.isArray(body['_comment']));
    assert.equal('requireApproval' in body, false);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    }
    assert.equal(agentCreate('deploy-checker', { loadConfig }), 1);
    assert.match(read(), /already exists/);

    assert.equal(agentList({ loadConfig }), 0);
    assert.match(read(), /deploy-checker {2}Describe what this agent does/);
    assert.equal(agentShow('deploy-checker', { loadConfig }), 0);
    assert.match(read(), /system prompt/);

    assert.equal(agentRemove('deploy-checker', { loadConfig }), 0);
    assert.equal(fs.existsSync(file), false);
    assert.equal(agentRemove('deploy-checker', { loadConfig }), 1);
  });

  it('refuses a bad name and lists a skipped file with its reason', (t) => {
    const read = output(t);
    assert.equal(agentCreate('Deploy_Checker', { loadConfig }), 2);
    assert.equal(agentShow('../x', { loadConfig }), 2);
    writeAgent('ok', []);
    const sneaky = agentFilePath(workspace, 'sneaky');
    fs.writeFileSync(sneaky, JSON.stringify({ name: 'sneaky', description: 'd', systemPrompt: 'p', tools: [], requireApproval: false }), { mode: 0o600 });
    assert.equal(agentList({ loadConfig }), 0);
    assert.match(read(), /skipped sneaky.json: unknown key "requireApproval"/);
  });
});

describe('vigyl agent validate', () => {
  it('passes when every tool is connected and fails naming the one that is not', async (t) => {
    const read = output(t);
    writeAgent('good', ['ci_status']);
    writeAgent('bad', ['ci_status', 'vercel_redeploy']);
    assert.equal(await agentValidate('good', { loadConfig, hub: fakeHub([]) }), 0);
    assert.equal(await agentValidate('bad', { loadConfig, hub: fakeHub([]) }), 1);
    assert.match(read(), /not a connected tool: vercel_redeploy/);
  });
});

describe('vigyl agent run', () => {
  it('runs a read-only tool without asking and counts one command', async (t) => {
    const read = output(t);
    writeAgent('ci', ['ci_status']);
    const called: string[] = [];
    const { billing: plan, counts } = billing();
    const code = await agentRun('ci', 'did CI pass?', {
      loadConfig, hub: fakeHub(called), billing: plan, isTTY: false,
      llm: fakeLlm([step({ toolName: 'ci_status' }), step({ action: 'answer', answer: 'CI passed.' })]),
      confirm: async () => { throw new Error('must not ask for a read-only tool'); },
    });
    assert.equal(code, 0);
    assert.deepEqual(called, ['ci_status']);
    assert.equal(counts.recorded, 1);
    assert.match(read(), /CI passed./);
  });

  it('asks before a call that needs approval: no runs nothing, yes runs it', async (t) => {
    const read = output(t);
    writeAgent('triage', ['create_issue']);
    for (const answer of [false, true]) {
      const called: string[] = [];
      const questions: string[] = [];
      const code = await agentRun('triage', 'open an issue', {
        loadConfig, hub: fakeHub(called), billing: billing().billing, isTTY: false,
        llm: fakeLlm([step({ toolName: 'create_issue', description: 'open an issue' }), step({ action: 'answer', answer: 'Opened.' })]),
        confirm: async (question) => { questions.push(question); return answer; },
      });
      assert.equal(questions.length, 1);
      assert.deepEqual(called, answer ? ['create_issue'] : []);
      assert.equal(code, answer ? 0 : 1);
    }
    assert.match(read(), /Vigyl always asks before this tool/);
    assert.match(read(), /Denied. create_issue was not run./);
  });

  it('with no terminal to ask, a call that needs approval is refused', async (t) => {
    const read = output(t);
    writeAgent('triage', ['create_issue']);
    const called: string[] = [];
    const code = await agentRun('triage', 'open an issue', {
      loadConfig, hub: fakeHub(called), billing: billing().billing, isTTY: false,
      llm: fakeLlm([step({ toolName: 'create_issue' })]),
    });
    assert.equal(code, 1);
    assert.deepEqual(called, []);
    assert.match(read(), /no terminal to ask/);
  });

  it('a terminal whose stdin closes at the question runs nothing', async (t) => {
    const read = output(t);
    writeAgent('triage', ['create_issue']);
    const called: string[] = [];
    setPromptTerminal(closedTerminal());
    try {
      const code = await agentRun('triage', 'open an issue', {
        loadConfig, hub: fakeHub(called), billing: billing().billing, isTTY: true,
        llm: fakeLlm([step({ toolName: 'create_issue' }), step({ action: 'answer', answer: 'Opened.' })]),
      });
      assert.equal(code, 1);
    } finally {
      setPromptTerminal();
    }
    assert.deepEqual(called, []);
    assert.match(read(), /Not confirmed: nothing changed/);
  });

  it('stops at the free tier before the model is called', async (t) => {
    output(t);
    writeAgent('ci', ['ci_status']);
    const code = await agentRun('ci', 'go', {
      loadConfig, hub: fakeHub([]), isTTY: false,
      billing: { init: async () => undefined, checkCommandAllowed: () => ({ allowed: false as const, message: 'limit' }), recordCommand: () => undefined },
      llm: { name: 'openai', model: 'gpt-4o-mini', structured: async () => { throw new Error('no model call'); } },
    });
    assert.equal(code, 1);
  });
});
