import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { UNREVIEWED_BANNER, VigylConfigSchema, loadHubRegistry, sha256Hex, type VigylConfig } from '@vigylx/daemon';
import { bundledHubPath, runbookInstall, runbookList, runbookSearch } from './runbook';
import { closedTerminal, setPromptTerminal } from '../prompt';

const LF = String.fromCharCode(10);
const TEXT = ['---', 'id: cache-clear', 'title: Clear the cache', '---', '1. [read] Size: `du -sh cache`', '2. [destructive] Delete it: `rm -rf cache`', ''].join(LF);

let dir: string;
let workspace: string;
let hub: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-hub-cli-'));
  workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace);
  hub = path.join(dir, 'registry.json');
  fs.writeFileSync(path.join(dir, 'cache-clear.md'), TEXT);
  fs.writeFileSync(
    hub,
    JSON.stringify({
      version: 1,
      runbooks: [
        { name: 'cache-clear', title: 'Clear the cache', description: 'Clear a cache folder.', author: 'someone', version: '1.0.0', file: 'cache-clear.md', sha256: sha256Hex(TEXT), rating: 4.5, reviewed: false, tags: ['cache'] },
      ],
    }),
  );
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

describe('vigyl runbook search / install', () => {
  it('search shows author, version, review state and rating', (t) => {
    const out = output(t);
    assert.equal(runbookSearch('cache', { hub }), 0);
    assert.match(out(), /cache-clear  1[.]0[.]0  unreviewed  by someone/);
    assert.match(out(), /4[.]5[/]5/);
  });

  it('refuses an unreviewed runbook without --unreviewed, before showing or writing anything', async (t) => {
    const out = output(t);
    assert.equal(await runbookInstall('cache-clear', { yes: true }, { hub, loadConfig: config() }), 1);
    assert.match(out(), /--unreviewed/);
    assert.equal(fs.existsSync(path.join(workspace, '.vigyl', 'runbooks', 'cache-clear.md')), false);
  });

  it('shows each step with its effective risk, asks, and installs with a banner', async (t) => {
    const out = output(t);
    assert.equal(await runbookInstall('cache-clear', { unreviewed: true }, { hub, loadConfig: config(), prompt: async () => 'no' }), 1);
    assert.match(out(), /effective risk: destructive/);
    assert.match(out(), /UNREVIEWED/);
    assert.equal(await runbookInstall('cache-clear', { unreviewed: true }, { hub, loadConfig: config(), prompt: async () => 'yes' }), 0);
    const file = path.join(workspace, '.vigyl', 'runbooks', 'cache-clear.md');
    assert.ok(fs.readFileSync(file, 'utf-8').includes(UNREVIEWED_BANNER));
    assert.equal(runbookList({ loadConfig: config() }), 0);
    assert.match(out(), /not run here yet/);
    assert.match(out(), /unreviewed community runbook/);
  });

  it('refuses a file whose checksum does not match', async (t) => {
    const out = output(t);
    fs.appendFileSync(path.join(dir, 'cache-clear.md'), '3. [destructive] More: `rm -rf data`' + LF);
    assert.equal(await runbookInstall('cache-clear', { unreviewed: true, yes: true }, { hub, loadConfig: config() }), 1);
    assert.match(out(), /sha256 does not match/);
  });

  it('the bundled hub is found in a checkout and validates', () => {
    assert.ok(loadHubRegistry(bundledHubPath()).runbooks.length >= 1);
  });
});

describe('vigyl runbook install with a closed stdin', () => {
  it('installs nothing when the typed yes gets no answer', async (t) => {
    const out = output(t);
    setPromptTerminal(closedTerminal());
    try {
      assert.equal(await runbookInstall('cache-clear', { unreviewed: true }, { hub, loadConfig: config() }), 1);
    } finally {
      setPromptTerminal();
    }
    assert.equal(fs.existsSync(path.join(workspace, '.vigyl', 'runbooks', 'cache-clear.md')), false);
    assert.match(out(), /Not confirmed: nothing changed/);
  });
});
