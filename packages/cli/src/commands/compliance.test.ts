import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema } from '@vigylx/daemon';
import { complianceExport } from './compliance';
import { AuditLog } from '@vigylx/daemon';

const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);
let workspace: string;

function options() {
  return {
    loadConfig: () =>
      VigylConfigSchema.parse({
        workspace_root: workspace,
        telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
        openai: { api_key: 'sk-test' },
      }),
  };
}

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(NL);
}

function writePolicy(value: unknown): void {
  fs.mkdirSync(path.join(workspace, '.vigyl'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.vigyl', 'policy.json'), typeof value === 'string' ? value : JSON.stringify(value));
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-m15-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('vigyl compliance export', () => {
  it('writes the folder and zip for the range', (t) => {
    new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).append({ type: 'approval_granted', actor: '1', target: 'deploy', outcome: 'success' });
    const out = output(t);
    const dir = path.join(workspace, 'evidence');
    assert.equal(complianceExport({ from: '2000-01-01', to: '2100-01-01', out: dir }, options()), 0);
    assert.match(out(), new RegExp('audit chain: intact'));
    const names = fs.readdirSync(dir);
    assert.equal(names.filter((name) => name.endsWith('.zip')).length, 1);
    const folder = names.find((name) => !name.endsWith('.zip')) ?? '';
    assert.ok(fs.existsSync(path.join(dir, folder, 'README.md')));
    assert.equal(fs.readFileSync(path.join(dir, folder, 'approvals.jsonl'), 'utf8').split(NL).filter(Boolean).length, 1);
  });

  it('needs a valid range', (t) => {
    output(t);
    assert.equal(complianceExport({ from: 'soon', to: '2100-01-01' }, options()), 1);
    assert.equal(complianceExport({ from: '2026-12-02', to: '2026-12-01' }, options()), 1);
  });

  it('--no-zip writes only the folder', (t) => {
    output(t);
    const dir = path.join(workspace, 'evidence');
    assert.equal(complianceExport({ from: '2000-01-01', to: '2100-01-01', out: dir, zip: false }, options()), 0);
    assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.zip')).length, 0);
  });
});
