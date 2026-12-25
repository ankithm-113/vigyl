import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { AuditLog, TrailStore, VigylConfigSchema } from '@vigylx/daemon';
import { auditShow, governanceExport } from './governance';

const NL = String.fromCharCode(10);
let workspace: string;

function options(written?: string[]) {
  return {
    loadConfig: () =>
      VigylConfigSchema.parse({
        workspace_root: workspace,
        telegram: { bot_token: 'unused-in-tests', allowed_chat_ids: [1] },
        openai: { api_key: 'not-a-real-value' },
      }),
    ...(written === undefined ? {} : { write: (text: string) => { written.push(text); } }),
  };
}

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(NL);
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-gov-')));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('vigyl governance export', () => {
  it('writes the pack and says the chain was verified', (t) => {
    new AuditLog({ stateDir: path.join(workspace, '.vigyl') }).append({ type: 'command_run', actor: '1', target: 'uptime', outcome: 'success' });
    const out = output(t);
    assert.equal(governanceExport({ from: '2000-01-01', to: '2100-01-01', format: 'json', out: path.join(workspace, 'ev') }, options()), 0);
    assert.match(out(), new RegExp('verified intact'));
    assert.match(out(), new RegExp('not legal advice'));
  });

  it('exits 1 on a broken chain', (t) => {
    const log = new AuditLog({ stateDir: path.join(workspace, '.vigyl') });
    log.append({ type: 'command_run', actor: '1', target: 'uptime', outcome: 'success' });
    log.append({ type: 'command_run', actor: '1', target: 'df', outcome: 'success' });
    const file = path.join(log.dir, log.files()[0] as string);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('uptime', 'whoami'));
    const out = output(t);
    assert.equal(governanceExport({ from: '2000-01-01', to: '2100-01-01' }, options()), 1);
    assert.match(out(), new RegExp('BROKEN'));
    assert.equal(governanceExport({ from: '2000-01-01', to: '2100-01-01', allowBrokenChain: true }, options()), 1);
  });

  it('refuses a bad format or dates', (t) => {
    output(t);
    assert.equal(governanceExport({ from: '2000-01-01', to: '2100-01-01', format: 'pdf' }, options()), 1);
    assert.equal(governanceExport({ from: 'soon', to: '2100-01-01' }, options()), 1);
  });
});

describe('vigyl audit show --trail', () => {
  it('prints the entry and the trail its ref names', (t) => {
    output(t);
    const stateDir = path.join(workspace, '.vigyl');
    const ref = new TrailStore({ stateDir }).save(
      { traceId: 'b'.repeat(32), kind: 'command', request: 'restart api', inputs: [], tools: [], commands: [], truncated: false,
        model: [{ agent: 'supervisor', feature: 'parsed_command', provider: 'openai', model: 'gpt-x', summary: { description: 'Restart the api' } }] },
      { type: 'command_run', target: 'restart' },
    );
    new AuditLog({ stateDir }).append({ type: 'command_run', actor: '1', target: 'restart', outcome: 'success', detail: { trailRef: ref } });
    const written: string[] = [];
    assert.equal(auditShow('1', { trail: true }, options(written)), 0);
    const text = written.join(NL);
    assert.match(text, new RegExp('Reasoning trail ' + ref));
    assert.match(text, new RegExp('description: Restart the api'));
    assert.equal(auditShow('2', {}, options([])), 1);
    assert.equal(auditShow('zero', {}, options([])), 1);
  });
});
