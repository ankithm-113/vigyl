import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { LayeredMemory, teamScope, type LlmProvider, type VigylConfig } from '@vigylx/daemon';
import {
  infraExport,
  infraImpact,
  knowledgeAdd,
  knowledgeAsk,
  knowledgeList,
  knowledgeSearch,
  memoryEdit,
  memoryForgetLayered,
  memoryListLayered,
  memoryShow,
  repoGraph,
} from './knowledge';

const NL = String.fromCharCode(10);

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'vigyl-kb-cli-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stdout: string[] = [];
  const stderr: string[] = [];
  t.mock.method(console, 'log', (text: string) => stdout.push(text));
  t.mock.method(console, 'error', (text: string) => stderr.push(text));
  const config = {
    workspace_root: root,
    provider: 'openai',
    openai: { api_key: 'unused', model: 'test-model' },
    billing: { url: 'https://billing.example', free_command_limit: 10, upgrade_url: 'https://example.com' },
    hitl: { require_for: ['production'], timeout_seconds: 300 },
    memory: { enabled: true, learn: true, teams: [{ id: 'payments', members: ['app:alice'] }] },
  } as unknown as VigylConfig;
  return {
    root,
    loadConfig: () => config,
    out: () => stripVTControlCharacters(stdout.join(NL)),
    err: () => stripVTControlCharacters(stderr.join(NL)),
  };
}

describe('vigyl memory --layer / --team', () => {
  it('lists, shows, edits and forgets within one team scope only', (t) => {
    const f = fixture(t);
    const memory = new LayeredMemory({ stateDir: join(f.root, '.vigyl'), teams: [{ id: 'payments', members: ['app:alice'] }] });
    const added = memory.semantic(teamScope('payments')).remember('payments deploys from the release branch');
    assert.ok(added.ok);
    const id = added.ok ? added.fact.id : '';
    assert.equal(memoryListLayered({ team: 'payments' }, { loadConfig: f.loadConfig }), 0);
    assert.match(f.out(), new RegExp(id + '  payments deploys'));
    assert.equal(memoryShow(id, {}, { loadConfig: f.loadConfig }), 1, 'not in the server scope');
    assert.equal(memoryShow(id, { team: 'payments' }, { loadConfig: f.loadConfig }), 0);
    assert.equal(memoryEdit(id, 'payments deploys from main', { team: 'payments' }, { loadConfig: f.loadConfig }), 0);
    assert.equal(memoryEdit(id, 'password=hunter2hunter2', { team: 'payments' }, { loadConfig: f.loadConfig }), 1);
    assert.equal(memoryListLayered({ team: 'nope' }, { loadConfig: f.loadConfig }), 1);
    assert.equal(memoryListLayered({ layer: 'bogus' }, { loadConfig: f.loadConfig }), 1);
    assert.equal(memoryListLayered({ layer: 'short' }, { loadConfig: f.loadConfig }), 0);
    assert.match(f.out(), new RegExp('running daemon only'));
    assert.equal(memoryForgetLayered(id, { team: 'payments' }, { loadConfig: f.loadConfig }), 0);
    assert.equal(memory.list(teamScope('payments')).length, 0);
  });
});

describe('vigyl knowledge', () => {
  it('adds a docs folder, lists, searches and answers with citations', async (t) => {
    const f = fixture(t);
    mkdirSync(join(f.root, 'docs'), { recursive: true });
    writeFileSync(join(f.root, 'docs', 'restart.md'), '# Restarting the api' + NL + NL + 'Run pm2 restart api, then check /health.');
    assert.equal(await knowledgeAdd('docs', { loadConfig: f.loadConfig }), 0);
    assert.equal(knowledgeList({ loadConfig: f.loadConfig }), 0);
    assert.match(f.out(), new RegExp('Restarting the api  [(]docs/restart.md[)]'));
    assert.equal(knowledgeSearch('restart the api', { loadConfig: f.loadConfig }), 0);
    const provider = {
      name: 'openai',
      model: 'fake',
      structured: async () => ({ parsed: { answer: 'Run pm2 restart api.', citations: [1] }, stopReason: 'stop', totalTokens: 5 }),
    } as unknown as LlmProvider;
    assert.equal(await knowledgeAsk('how do I restart the api', { loadConfig: f.loadConfig, provider }), 0);
    assert.match(f.out(), new RegExp('Sources:' + NL + '  .1. Restarting the api [(]docs/restart.md[)]'));
    assert.equal(await knowledgeAdd('../outside', { loadConfig: f.loadConfig }), 1);
  });
});

describe('vigyl repo graph and vigyl infra', () => {
  it('summarises the repo and one file', async (t) => {
    const f = fixture(t);
    mkdirSync(join(f.root, 'src'), { recursive: true });
    writeFileSync(join(f.root, 'CODEOWNERS'), 'src/ @acme/core');
    writeFileSync(join(f.root, 'src', 'a.ts'), "import { b } from './b';");
    writeFileSync(join(f.root, 'src', 'b.ts'), 'export const b = 1;');
    const gitRunner = async () => '';
    assert.equal(await repoGraph({}, { loadConfig: f.loadConfig, gitRunner }), 0);
    assert.match(f.out(), new RegExp('source files: 2, import edges: 1'));
    assert.equal(await repoGraph({ file: 'src/b.ts' }, { loadConfig: f.loadConfig, gitRunner }), 0);
    assert.match(f.out(), new RegExp('imported by: src/a.ts'));
    assert.match(f.out(), new RegExp('owners: @acme/core'));
  });

  it('answers what breaks if a database goes down, and exports JSON', async (t) => {
    const f = fixture(t);
    mkdirSync(join(f.root, '.vigyl'), { recursive: true });
    writeFileSync(join(f.root, '.vigyl', 'catalog.json'), JSON.stringify({ services: [
      { name: 'api', tier: 1, owner: '@acme/api', mcp: { database: 'orders' } },
      { name: 'web', tier: 1, depends_on: ['api'] },
    ] }));
    const serviceMap = async () => ({ nodes: [], edges: [], notes: [] });
    assert.equal(await infraImpact('database:orders', {}, { loadConfig: f.loadConfig, serviceMap }), 0);
    assert.match(f.out(), new RegExp('service:web  tier 1'));
    assert.match(f.out(), new RegExp('service:api uses database:orders'));
    assert.equal(await infraImpact('nothing-here', {}, { loadConfig: f.loadConfig, serviceMap }), 1);
    assert.equal(await infraExport({}, { loadConfig: f.loadConfig, serviceMap }), 0);
  });
});
