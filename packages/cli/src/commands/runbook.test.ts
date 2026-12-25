import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema, catalogPath, runbooksDir, type McpTool } from '@vigylx/daemon';
import { closedTerminal, setPromptTerminal } from '../prompt';
import {
  catalogGraph,
  catalogImpact,
  catalogList,
  catalogShow,
  catalogValidate,
  runbookList,
  runbookRun,
  runbookShow,
  runbookValidate,
  type RunbookHub,
} from './runbook';

const NL = String.fromCharCode(10);
const BT = '`';
let workspace: string;

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-rb-')));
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
  { name: 'pg_query', description: '', serverId: 'db', inputSchema: {}, readOnly: true, destructive: false },
  { name: 'k8s_restart', description: '', serverId: 'k8s', inputSchema: {}, readOnly: false, destructive: false },
];

function fakeHub(called: string[]): () => RunbookHub {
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

const POOL = [
  '---',
  'id: pg-pool',
  'triggers: ["too many connections"]',
  '---',
  '# Pool exhausted',
  '1. [read] Count: ' + BT + 'pg_query {"sql":"SELECT 1"}' + BT,
  '2. [write] Restart: ' + BT + 'k8s_restart {"deployment":"api"}' + BT,
  '3. [read] Disk: ' + BT + 'df -h' + BT,
].join(NL);

function writeRunbook(name: string, text: string): string {
  const dir = runbooksDir(workspace);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  fs.writeFileSync(file, text, { mode: 0o600 });
  return file;
}

describe('vigyl runbook', () => {
  it('list, show and validate', (t) => {
    const out = output(t);
    const file = writeRunbook('pool.md', POOL);
    writeRunbook('bad.md', ['---', 'id: bad', '---', '1. [read] nothing here'].join(NL));
    assert.equal(runbookList({ loadConfig }), 0);
    assert.equal(runbookShow('pg-pool', { loadConfig }), 0);
    assert.equal(runbookShow('nope', { loadConfig }), 1);
    assert.equal(runbookValidate(file), 0);
    assert.equal(runbookValidate(path.join(runbooksDir(workspace), 'bad.md')), 1);
    const text = out();
    assert.match(text, /pg-pool  Pool exhausted/);
    assert.match(text, /skipped bad.md: line 4: step 1 has no action/);
    assert.match(text, /shell: df -h/);
    assert.match(text, /pg-pool is valid: 3 step/);
  });

  it('validate refuses a shell step the blocklist would refuse', (t) => {
    const out = output(t);
    const file = writeRunbook('root.md', ['---', 'id: root', '---', '1. [write] Root: ' + BT + 'sudo reboot' + BT].join(NL));
    assert.equal(runbookValidate(file), 1);
    assert.match(out(), /refused by the blocklist/);
  });

  it('run asks at the terminal for the write step and runs the rest', async (t) => {
    const out = output(t);
    writeRunbook('pool.md', POOL);
    const called: string[] = [];
    const shell: string[] = [];
    const questions: string[] = [];
    const b = billing();
    const code = await runbookRun('pg-pool', {}, {
      loadConfig,
      hub: fakeHub(called),
      billing: b.billing,
      runShell: async (command) => { shell.push(command); return { exitCode: 0, output: 'ok' }; },
      confirm: async (question) => { questions.push(question); return true; },
      isTTY: true,
    });
    assert.equal(code, 0);
    assert.deepEqual(called, ['pg_query', 'k8s_restart']);
    assert.deepEqual(shell, ['df -h']);
    assert.deepEqual(questions, ['Run step 2?']);
    assert.equal(b.counts.recorded, 1);
    assert.match(out(), /Runbook pg-pool: done, 3 step/);
  });

  it('a denial stops the run; with no terminal it stops without asking', async (t) => {
    output(t);
    writeRunbook('pool.md', POOL);
    const called: string[] = [];
    const shell: string[] = [];
    const runShell = async (command: string) => { shell.push(command); return { exitCode: 0, output: 'ok' }; };
    const denied = await runbookRun('pg-pool', {}, {
      loadConfig, hub: fakeHub(called), billing: billing().billing, runShell, confirm: async () => false, isTTY: true,
    });
    assert.equal(denied, 1);
    assert.deepEqual(called, ['pg_query']);
    assert.deepEqual(shell, []);

    const noTerminal = await runbookRun('pg-pool', {}, { loadConfig, hub: fakeHub(called), billing: billing().billing, runShell, isTTY: false });
    assert.equal(noTerminal, 1);
    assert.deepEqual(called, ['pg_query', 'pg_query']);
    assert.deepEqual(shell, []);

    // A terminal whose stdin closes at the question: no answer is a no; nothing more runs.
    setPromptTerminal(closedTerminal());
    try {
      const closed = await runbookRun('pg-pool', {}, { loadConfig, hub: fakeHub(called), billing: billing().billing, runShell, isTTY: true });
      assert.equal(closed, 1);
    } finally {
      setPromptTerminal();
    }
    assert.deepEqual(called, ['pg_query', 'pg_query', 'pg_query']);
    assert.deepEqual(shell, []);
  });

  it('--dry-run runs nothing and charges nothing', async (t) => {
    const out = output(t);
    writeRunbook('pool.md', POOL);
    const called: string[] = [];
    const b = billing();
    const code = await runbookRun('pg-pool', { dryRun: true }, {
      loadConfig, hub: fakeHub(called), billing: b.billing,
      runShell: async () => { throw new Error('must not run'); },
      confirm: async () => { throw new Error('must not ask'); },
    });
    assert.equal(code, 0);
    assert.deepEqual(called, []);
    assert.equal(b.counts.recorded, 0);
    assert.match(out(), /2. .write. Restart[^]*effective risk: write -> asks a person first/);
  });
});

describe('vigyl catalog', () => {
  function writeCatalog(raw: unknown): void {
    fs.mkdirSync(path.dirname(catalogPath(workspace)), { recursive: true });
    fs.writeFileSync(catalogPath(workspace), JSON.stringify(raw));
  }

  it('list, show, graph and impact', (t) => {
    const out = output(t);
    writeCatalog({
      services: [
        { name: 'web', tier: 1, depends_on: ['api'] },
        { name: 'api', tier: 1, owner: 'backend', depends_on: ['postgres'], mcp: { k8s_deployment: 'api' } },
        { name: 'postgres', tier: 1 },
      ],
    });
    assert.equal(catalogList({ loadConfig }), 0);
    assert.equal(catalogShow('api', { loadConfig }), 0);
    assert.equal(catalogShow('nope', { loadConfig }), 1);
    assert.equal(catalogGraph({ loadConfig }), 0);
    assert.equal(catalogImpact('postgres', { loadConfig }), 0);
    assert.equal(catalogValidate({ loadConfig }), 0);
    const text = out();
    assert.match(text, /mcp k8s_deployment: api/);
    assert.match(text, /`-- api [(]tier 1, backend[)]/);
    assert.match(text, /2 service[(]s[)] depend on postgres/);
    assert.match(text, /web  tier 1, through api/);
  });

  it('validate fails on an unknown dependency, a cycle or an unknown runbook', (t) => {
    const out = output(t);
    writeCatalog({ services: [{ name: 'a', tier: 1, depends_on: ['b', 'ghost'] }, { name: 'b', tier: 2, depends_on: ['a'], runbooks: ['nope'] }] });
    assert.equal(catalogValidate({ loadConfig }), 1);
    const text = out();
    assert.match(text, /not in the catalog/);
    assert.match(text, /dependency cycle: a -> b -> a/);
    assert.match(text, /runbook "nope", which does not exist/);
  });

  it('says when there is no catalog', (t) => {
    const out = output(t);
    assert.equal(catalogList({ loadConfig }), 1);
    assert.match(out(), /no catalog/);
  });
});
