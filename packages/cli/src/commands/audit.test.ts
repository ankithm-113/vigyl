import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { AuditLog, VigylConfigSchema } from '@vigylx/daemon';
import { auditExport, auditList, auditVerify } from './audit';

const NL = String.fromCharCode(10);
let workspace: string;

function options(extra: { write?: (text: string) => void } = {}) {
  return {
    loadConfig: () =>
      VigylConfigSchema.parse({
        workspace_root: workspace,
        telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
        openai: { api_key: 'sk-test' },
      }),
    ...extra,
  };
}

function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(NL);
}

function seed(): AuditLog {
  const log = new AuditLog({ stateDir: path.join(workspace, '.vigyl') });
  log.append({ type: 'daemon_started', actor: 'system', outcome: 'success', detail: { version: '0.7.0' } });
  log.append({ type: 'command_run', actor: 'phone', target: '=SUM(A1:A9)', outcome: 'success', detail: { exitCode: 0 } });
  log.append({ type: 'device_added', actor: 'owner', target: 'abc123', outcome: 'success' });
  return log;
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-audit-'));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl audit', () => {
  it('verify says intact for an untouched log', (t) => {
    const read = output(t);
    seed();
    assert.equal(auditVerify(options()), 0);
    assert.match(read(), /intact: entries 1 to 3/);
  });

  it('verify exits 1 and names the entry after one byte is edited', (t) => {
    const read = output(t);
    const log = seed();
    const file = path.join(log.dir, log.files()[0] ?? '');
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.replace('abc123', 'abc124'));
    assert.equal(auditVerify(options()), 1);
    assert.match(read(), /broken at entry 3: entry 3 has been changed/);
  });

  it('verify with no log yet is not an error', (t) => {
    const read = output(t);
    assert.equal(auditVerify(options()), 0);
    assert.match(read(), /No audit log yet/);
  });

  it('list filters by type and actor, and refuses an unknown type', (t) => {
    const read = output(t);
    seed();
    assert.equal(auditList({ type: 'device_added' }, options()), 0);
    assert.match(read(), /device_added/);
    assert.doesNotMatch(read(), /command_run/);
    assert.equal(auditList({ actor: 'phone' }, options()), 0);
    assert.match(read(), /command_run/);
    assert.equal(auditList({ type: 'nope' }, options()), 1);
    assert.equal(auditList({ since: 'yesterday-ish' }, options()), 1);
  });

  it('export csv defuses formula cells; jsonl is one entry per line', (t) => {
    output(t);
    seed();
    let csv = '';
    assert.equal(auditExport({ format: 'csv' }, options({ write: (text) => { csv = text; } })), 0);
    assert.ok(csv.includes(",'=SUM(A1:A9),"), csv);
    let jsonl = '';
    assert.equal(auditExport({ format: 'jsonl', type: 'command_run' }, options({ write: (text) => { jsonl = text; } })), 0);
    const lines = jsonl.split(NL).filter((line) => line !== '');
    assert.equal(lines.length, 1);
    assert.equal((JSON.parse(lines[0] ?? '{}') as { seq: number }).seq, 2);
    assert.equal(auditExport({ format: 'xml' }, options()), 1);
  });

  it('export --out writes a new owner-only file and will not overwrite one', (t) => {
    output(t);
    seed();
    const out = path.join(workspace, 'export.csv');
    assert.equal(auditExport({ format: 'csv', out, since: '2000-01-01', until: '2999-12-31' }, options()), 0);
    if (process.platform !== 'win32') assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(out, 'utf8').split(String.fromCharCode(13, 10)).filter((l) => l !== '').length, 4);
    assert.equal(auditExport({ format: 'csv', out }, options()), 1);
  });

  it('nothing in the command writes to the log', (t) => {
    output(t);
    const log = seed();
    const file = path.join(log.dir, log.files()[0] ?? '');
    const before = fs.readFileSync(file, 'utf8');
    auditVerify(options());
    auditList({}, options());
    auditExport({ format: 'csv' }, options({ write: () => undefined }));
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });
});
