import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { DelegationStore, VigylConfigSchema, type A2aTransport } from '@vigylx/daemon';
import { a2aCall, a2aCard, delegationsCancel, delegationsList } from './a2a';
import { closedTerminal, setPromptTerminal } from '../prompt';
import { skillsExport, skillsImport } from './skills';

const NL = String.fromCharCode(10);
const BT = '`';
let workspace: string;

function loadConfig(extra: Record<string, unknown> = {}) {
  return () => VigylConfigSchema.parse({
    workspace_root: workspace,
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'sk-test' },
    billing: { url: 'https://billing.example' },
    hitl: { require_for: [] },
    ...extra,
  });
}

function quiet(t: TestContext): string[] {
  const out: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => out.push(a.join(' ')));
  t.mock.method(console, 'error', (...a: unknown[]) => out.push(a.join(' ')));
  return out;
}

const CARD = {
  name: 'Peer', description: 'd', version: '1', capabilities: {}, defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'],
  supportedInterfaces: [{ url: 'https://peer.example.com/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
  skills: [{ id: 'triage', name: 'Triage', description: 'x', tags: [] }],
};

function peer(): { transport: A2aTransport; posts: number } {
  const state = { posts: 0 };
  const transport: A2aTransport = async (_url, request) => {
    if (request.method === 'GET') return { status: 200, headers: {}, body: JSON.stringify(CARD) };
    state.posts += 1;
    return { status: 200, headers: {}, body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { message: { messageId: 'r', role: 'ROLE_AGENT', parts: [{ text: 'ok' }] } } }) };
  };
  return { transport, get posts() { return state.posts; } } as { transport: A2aTransport; posts: number };
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-a2a-')));
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('vigyl a2a call', () => {
  it('refuses to run with no terminal to ask', async (t) => {
    const out = quiet(t);
    const p = peer();
    assert.equal(await a2aCall('https://peer.example.com', 'triage', {}, { loadConfig: loadConfig(), isTTY: false, transport: p.transport }), 1);
    assert.equal(p.posts, 0);
    assert.match(out.join(NL), /asks before sending/);
  });

  it('a no sends nothing; a yes sends the task and records the delegation', async (t) => {
    quiet(t);
    const declined = peer();
    assert.equal(await a2aCall('https://peer.example.com', 'triage', {}, { loadConfig: loadConfig(), confirm: async () => false, transport: declined.transport }), 1);
    assert.equal(declined.posts, 0);
    // A terminal whose stdin closes at the question sends nothing.
    const closed = peer();
    setPromptTerminal(closedTerminal());
    try {
      assert.equal(await a2aCall('https://peer.example.com', 'triage', {}, { loadConfig: loadConfig(), isTTY: true, transport: closed.transport }), 1);
    } finally {
      setPromptTerminal();
    }
    assert.equal(closed.posts, 0);
    const accepted = peer();
    assert.equal(await a2aCall('https://peer.example.com', 'triage', { timeLimit: '5' }, { loadConfig: loadConfig(), confirm: async () => true, transport: accepted.transport }), 0);
    assert.equal(accepted.posts, 1);
    const list = new DelegationStore({ stateDir: path.join(workspace, '.vigyl') }).list();
    assert.equal(list.length, 1);
    assert.equal(list[0]?.state, 'completed');
  });

  it('takes the token from a named variable, never the token on the command line', async (t) => {
    const out = quiet(t);
    assert.equal(await a2aCall('https://peer.example.com', 'x', { tokenEnv: 'abc-not-a-name' }, { loadConfig: loadConfig(), confirm: async () => true }), 1);
    assert.equal(await a2aCall('https://peer.example.com', 'x', { tokenEnv: 'PEER_TOKEN' }, { loadConfig: loadConfig(), confirm: async () => true, env: {} }), 1);
    assert.match(out.join(NL), /NAME of an environment variable/);
  });
});

describe('vigyl a2a card and delegations', () => {
  it('shows the card only when configured', (t) => {
    const out = quiet(t);
    assert.equal(a2aCard({ loadConfig: loadConfig() }), 0);
    assert.match(out.join(NL), /a2a.enabled is not set/);
    out.length = 0;
    assert.equal(a2aCard({ loadConfig: loadConfig({ api: { enabled: true }, a2a: { enabled: true, public_url: 'https://vigyl.example.com' } }) }), 0);
    assert.match(out.join(NL), /vigyl[.]example[.]com[/]a2a/);
  });

  it('lists and cancels', (t) => {
    const out = quiet(t);
    const store = new DelegationStore({ stateDir: path.join(workspace, '.vigyl') });
    const d = store.create('a2a', 'https://peer.example.com', { task: 'x', allowedSkills: ['triage'], timeLimitMinutes: 5 }, 'cli');
    assert.equal(delegationsList({ loadConfig: loadConfig() }), 0);
    assert.ok(out.join(NL).includes(d.id));
    assert.equal(delegationsCancel(d.id, { loadConfig: loadConfig() }), 0);
    assert.equal(store.get(d.id)?.state, 'cancelled');
    assert.equal(delegationsCancel(d.id, { loadConfig: loadConfig() }), 1);
  });
});

describe('vigyl skills', () => {
  it('exports a runbook and imports it back as an unreviewed draft', (t) => {
    quiet(t);
    const dir = path.join(workspace, '.vigyl', 'runbooks');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'disk.md'), ['---', 'id: disk', 'title: Disk', '---', '1. [read] Space: ' + BT + 'df -h' + BT].join(NL), { mode: 0o600 });
    assert.equal(skillsExport('disk', { out: path.join(workspace, 'skills') }, { loadConfig: loadConfig() }), 0);
    fs.rmSync(path.join(dir, 'disk.md'));
    assert.equal(skillsImport(path.join(workspace, 'skills', 'disk'), { loadConfig: loadConfig() }), 0);
    assert.match(fs.readFileSync(path.join(dir, 'disk.md'), 'utf8'), /reviewed: false/);
    assert.equal(skillsExport('nope', { out: path.join(workspace, 'skills') }, { loadConfig: loadConfig() }), 1);
  });
});
