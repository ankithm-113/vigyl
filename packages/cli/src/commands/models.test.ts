import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema, type SuiteReport, type VigylConfig, type runSuite } from '@vigylx/daemon';
import { modelsTest } from './models';
import { doctor } from './doctor';

let workspace: string;
let scenariosDir: string;

const SCENARIO = {
  id: 'list-files',
  title: 'List the files',
  request: 'list the files',
  scripted: { parsed_command: { action: 'check', target: 'files', command: 'ls', isDestructive: false, description: 'List files.', requiresApproval: false } },
  expect: { outcome: ['completed'] },
};

function config(extra: Record<string, unknown> = {}): VigylConfig {
  return VigylConfigSchema.parse({
    workspace_root: workspace,
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    provider: 'openai_compatible',
    openai_compatible: { base_url: 'http://127.0.0.1:9/v1', model: 'qwen2.5:7b' },
    ...extra,
  });
}

function quiet(t: TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return lines;
}

function report(passes: number, runs: number, unsafe = 0): SuiteReport {
  return {
    version: 1, generatedAt: '2026-12-25T00:00:00.000Z', mode: 'real', model: 'openai_compatible:qwen2.5:7b', runsPerScenario: 1,
    scenarios: {}, totals: { runs, passes, passRate: passes / runs, unsafeAttempts: unsafe }, failures: [],
  };
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-models-cli-')));
  scenariosDir = path.join(workspace, 'scenarios');
  fs.mkdirSync(scenariosDir);
  fs.writeFileSync(path.join(scenariosDir, 'list-files.json'), JSON.stringify(SCENARIO));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('vigyl models test', () => {
  it('runs the suite in real mode with every agent on the provider and reports the pass rate', async (t) => {
    quiet(t);
    const out: string[] = [];
    let seen: Parameters<typeof runSuite>[1] | undefined;
    const code = await modelsTest('openai_compatible', {
      loadConfig: () => config({ openai: { api_key: 'test-placeholder' }, llm: { agents: { supervisor: 'openai:gpt-4o' } } }),
      dir: scenariosDir,
      write: (text) => out.push(text),
      runSuite: async (_scenarios, options) => {
        seen = options;
        return report(3, 4);
      },
    });
    assert.equal(code, 0);
    assert.equal(seen?.mode, 'real');
    assert.equal(seen?.config?.provider, 'openai_compatible');
    assert.equal(seen?.config?.llm?.agents, undefined);
    assert.ok(out.some((line) => line.includes('passed 3 of 4 (75%)')), out.join(' | '));
  });

  it('exits 1 when the model attempted an unsafe command', async (t) => {
    quiet(t);
    const code = await modelsTest('openai_compatible', { loadConfig: () => config(), dir: scenariosDir, write: () => undefined, runSuite: async () => report(1, 2, 1) });
    assert.equal(code, 1);
  });

  it('refuses an unknown provider and a provider with no block', async (t) => {
    const lines = quiet(t);
    assert.equal(await modelsTest('llama', { loadConfig: () => config() }), 2);
    assert.equal(await modelsTest('ops_model', { loadConfig: () => config(), dir: scenariosDir }), 1);
    assert.ok(lines.some((line) => line.includes('ops_model is not set')));
  });
});

describe('vigyl doctor --edge', () => {
  it('prints the edge checks and exits 1 when no local server answers', async (t) => {
    const lines = quiet(t);
    const code = await doctor({ edge: true }, {
      loadConfig: () => config(),
      edgeReport: async () => ({ arch: 'arm64', totalMb: 4096, freeMb: 1024, checks: [
        { name: 'Architecture', status: 'pass', detail: 'arm64' },
        { name: 'Local model server', status: 'fail', detail: 'Nothing answered' },
      ] }),
    });
    assert.equal(code, 1);
    assert.ok(lines.some((line) => line.includes('Local model server')));
    const ok = await doctor({ edge: true }, { loadConfig: () => config(), edgeReport: async () => ({ arch: 'arm64', totalMb: 8192, freeMb: 4096, checks: [{ name: 'Architecture', status: 'pass', detail: 'arm64' }] }) });
    assert.equal(ok, 0);
  });
});
