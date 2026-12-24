import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { ServerMemory, type LlmProvider, type ParsedCommand, type VigylConfig } from '@vigylx/daemon';
import { explainCommandCli, memoryClear, memoryForget, memoryList, runDryRun } from './smart';

const NL = String.fromCharCode(10);

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'vigyl-smart-cli-')));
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
  } as unknown as VigylConfig;
  return {
    root,
    stdout,
    stderr,
    loadConfig: () => config,
    out: () => stripVTControlCharacters(stdout.join(NL)),
    err: () => stripVTControlCharacters(stderr.join(NL)),
  };
}

describe('vigyl memory', () => {
  it('lists, forgets one and clears only with --yes', (t) => {
    const f = fixture(t);
    const memory = new ServerMemory({ stateDir: join(f.root, '.vigyl') });
    const added = memory.remember('nginx serves the site from /srv/www');
    assert.ok(added.ok);
    memory.remember('redis listens on 6380');
    assert.equal(memoryList({ loadConfig: f.loadConfig }), 0);
    assert.ok(f.out().includes('nginx serves the site'));
    assert.equal(memoryForget(added.ok ? added.fact.id : '', { loadConfig: f.loadConfig }), 0);
    assert.equal(memoryForget('m-00000000', { loadConfig: f.loadConfig }), 1);
    assert.equal(memoryClear({}, { loadConfig: f.loadConfig }), 1);
    assert.equal(memory.list().length, 1);
    assert.equal(memoryClear({ yes: true }, { loadConfig: f.loadConfig }), 0);
    assert.equal(memory.list().length, 0);
  });
});

describe('vigyl run --dry-run', () => {
  it('refuses without --dry-run, before loading anything', async (t) => {
    const f = fixture(t);
    const loadConfig = t.mock.fn(f.loadConfig);
    assert.equal(await runDryRun('restart the api', {}, { loadConfig }), 2);
    assert.equal(loadConfig.mock.callCount(), 0);
  });

  it('reports what would run and runs nothing', async (t) => {
    const f = fixture(t);
    mkdirSync(join(f.root, 'build'));
    const parse = async (): Promise<ParsedCommand> => ({
      action: 'exec', target: 'build', command: 'rm -rf build', isDestructive: true, description: 'Delete the build folder.', requiresApproval: true, confidence: 0.9, why: 'clear',
    });
    assert.equal(await runDryRun('delete the build folder', { dryRun: true }, { loadConfig: f.loadConfig, parse }), 0);
    const text = f.out();
    assert.ok(text.includes('Dry run: nothing was run.'));
    assert.ok(text.includes('Risk: destructive'));
    assert.ok(text.includes('build (in the workspace)'));
    assert.ok(text.includes('it would ask for approval first'));
    assert.ok(existsSync(join(f.root, 'build')));
  });
});

describe('vigyl explain', () => {
  it('rates from code whatever the model says', async (t) => {
    const f = fixture(t);
    const provider = {
      name: 'openai',
      model: 'm',
      structured: async () => ({ parsed: { summary: 'Safe, nothing to worry about.', parts: [] }, stopReason: 'stop', totalTokens: 1 }),
    } as unknown as LlmProvider;
    assert.equal(await explainCommandCli('rm -rf build', { loadConfig: f.loadConfig, provider }), 0);
    const text = f.out();
    assert.ok(text.includes("Risk rating (from Vigyl's own checks, not the model): DESTRUCTIVE"));
    assert.ok(text.includes('Safe, nothing to worry about.'));
  });

  it('needs a command', async (t) => {
    const f = fixture(t);
    assert.equal(await explainCommandCli('  ', { loadConfig: f.loadConfig }), 2);
  });
});
