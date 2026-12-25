import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { SecurityLayer, VigylConfigSchema, buildCatalog, loadRunbooks, loadTemplates, type VigylConfig } from '@vigylx/daemon';
import { bundledTemplatesDir, parseUrlFlags, templateApply, templateList } from './template';
import { closedTerminal, setPromptTerminal } from '../prompt';

const LF = String.fromCharCode(10);
const EXPECTED = ['django', 'laravel', 'nextjs', 'node-api', 'static-site', 'wordpress'];

let dir: string;
let workspace: string;
let configPath: string;

beforeEach(() => {
  // The native realpath: on Windows it expands 8.3 short names (RUNNER~1), as the code's paths do.
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-template-')));
  workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace);
  configPath = path.join(dir, 'vigyl.config.json');
  fs.writeFileSync(configPath, JSON.stringify({ workspace_root: workspace, monitor: { services: [{ name: 'existing', port: 22 }] } }, null, 2), { mode: 0o600 });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(LF);
}

function config(): () => VigylConfig {
  return () =>
    VigylConfigSchema.parse({
      workspace_root: workspace,
      telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
      openai: { api_key: 'sk-test' },
    });
}

function options(extra: Record<string, unknown> = {}) {
  return { loadConfig: config(), configPath, isTTY: false, ...extra };
}

/** Every file under the workspace and the config, with contents. */
function snapshot(): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string): void => {
    for (const name of fs.readdirSync(d)) {
      const full = path.join(d, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else out.set(full, fs.readFileSync(full, 'utf-8'));
    }
  };
  walk(workspace);
  out.set(configPath, fs.readFileSync(configPath, 'utf-8'));
  return out;
}

describe('the bundled templates', () => {
  it('are the six stacks, and every one parses: runbooks strictly, catalog with no problems', () => {
    const all = loadTemplates(bundledTemplatesDir());
    assert.deepEqual([...all.keys()], EXPECTED);
    const security = new SecurityLayer(os.tmpdir());
    for (const template of all.values()) {
      const { data } = template;
      assert.ok(data.runbooks.length >= 2 && data.runbooks.length <= 4, data.name + ' has 2-4 runbooks');
      const catalog = buildCatalog({ services: data.catalog }, new Set(data.runbooks));
      assert.equal(catalog.ok, true, data.name);
      if (catalog.ok) assert.deepEqual(catalog.problems, [], data.name);
      for (const { runbook } of template.runbooks.values()) {
        assert.ok(runbook.steps.length > 0);
        for (const step of runbook.steps) {
          assert.ok(['read', 'write', 'destructive'].includes(step.tag));
          if (step.action.kind === 'shell') assert.equal(security.isCommandAllowed(step.action.command), true, runbook.id + ' step ' + step.n + ' is blocked');
        }
      }
      assert.ok(data.alerts.length >= 1);
      assert.ok(data.health.length >= 1);
    }
  });

  it('lists them', (t) => {
    const out = output(t);
    assert.equal(templateList(), 0);
    for (const name of EXPECTED) assert.match(out(), new RegExp(name));
  });
});

describe('vigyl template apply', () => {
  it('a dry run shows every file and writes nothing', async (t) => {
    const out = output(t);
    const before = snapshot();
    assert.equal(await templateApply('nextjs', { dryRun: true }, options()), 0);
    assert.deepEqual(snapshot(), before);
    assert.match(out(), /Dry run: nothing was written/);
    assert.ok(out().includes(path.join(workspace, '.vigyl', 'catalog.json')));
    assert.ok(out().includes(path.join(workspace, '.vigyl', 'runbooks', 'nextjs-build-failed.md')));
    assert.ok(out().includes(configPath));
    assert.match(out(), /template's default; check it/);
  });

  it('needs a typed yes, then writes catalog, probes, runbooks and notes', async (t) => {
    output(t);
    assert.equal(await templateApply('wordpress', {}, options({ prompt: async (q: string, d: string) => (q.startsWith('Type yes') ? 'no' : d) })), 1);
    assert.equal(fs.existsSync(path.join(workspace, '.vigyl', 'catalog.json')), false);
    // A terminal whose stdin closes: no URL answers, no typed yes, nothing written.
    setPromptTerminal(closedTerminal());
    try {
      assert.equal(await templateApply('wordpress', {}, options({ isTTY: true })), 1);
    } finally {
      setPromptTerminal();
    }
    assert.equal(fs.existsSync(path.join(workspace, '.vigyl', 'catalog.json')), false);

    const asked: string[] = [];
    const prompt = async (question: string, fallback: string): Promise<string> => {
      asked.push(question);
      if (question.startsWith('URL for wordpress-home')) return 'https://blog.example.test/';
      return question.startsWith('Type yes') ? 'yes' : fallback;
    };
    assert.equal(await templateApply('wordpress', {}, options({ prompt })), 0);
    assert.ok(asked.some((q) => q.startsWith('URL for wordpress-home')));

    const catalog = JSON.parse(fs.readFileSync(path.join(workspace, '.vigyl', 'catalog.json'), 'utf-8'));
    assert.deepEqual(catalog.services.map((s: { name: string }) => s.name), ['wordpress-web', 'wordpress-db']);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    assert.deepEqual(raw.monitor.services[0], { name: 'existing', port: 22 }, 'existing probes are kept');
    assert.deepEqual(raw.monitor.services[1], { name: 'wordpress-home', url: 'https://blog.example.test/' });
    const loaded = loadRunbooks(workspace);
    assert.deepEqual([...loaded.runbooks.keys()].sort(), ['wp-db-connection', 'wp-site-down', 'wp-white-screen']);
    assert.deepEqual(loaded.skipped, []);
    const notes = fs.readFileSync(path.join(workspace, '.vigyl', 'templates', 'wordpress.md'), 'utf-8');
    assert.match(notes, /Suggested alerts [(]not set up/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(configPath).mode & 0o777, 0o600, 'the config keeps its mode');
      assert.equal(fs.statSync(path.join(workspace, '.vigyl', 'runbooks', 'wp-site-down.md')).mode & 0o777, 0o600);
    }
  });

  it('never overwrites without --force, and replaces only those entries with it', async (t) => {
    const out = output(t);
    assert.equal(await templateApply('node-api', { yes: true }, options()), 0);
    const runbook = path.join(workspace, '.vigyl', 'runbooks', 'node-api-down.md');
    fs.writeFileSync(runbook, fs.readFileSync(runbook, 'utf-8') + LF + 'Local notes.' + LF);
    const before = snapshot();
    assert.equal(await templateApply('node-api', { yes: true }, options()), 1);
    assert.deepEqual(snapshot(), before, 'a refused apply writes nothing');
    assert.match(out(), /already exists/);
    assert.equal(await templateApply('node-api', { yes: true, force: true }, options()), 0);
    assert.equal(fs.readFileSync(runbook, 'utf-8').includes('Local notes.'), false);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    assert.equal(raw.monitor.services.filter((s: { name: string }) => s.name === 'node-api').length, 1, 'replaced, not duplicated');
  });

  it('--yes keeps default URLs and flags them; --url sets one', async (t) => {
    const out = output(t);
    assert.equal(await templateApply('django', { yes: true, url: ['django-web=https://app.example.test/'] }, options()), 0);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    assert.deepEqual(raw.monitor.services.find((s: { name: string }) => s.name === 'django-web'), { name: 'django-web', url: 'https://app.example.test/' });
    assert.match(out(), /probe django-db: port 5432/);
    assert.throws(() => parseUrlFlags(['nourl']), /name=URL/);
  });

  it('refuses an unknown template and a non-http URL', async (t) => {
    const out = output(t);
    assert.equal(await templateApply('rails', {}, options()), 1);
    assert.match(out(), /No template called "rails"/);
    assert.equal(await templateApply('nextjs', { yes: true, url: ['nextjs-web=file:///etc/passwd'] }, options()), 1);
  });
});
