import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { VigylConfigSchema, type VigylConfig } from '@vigylx/daemon';

import { backupVerify, certs } from './security-checks';

let workspace: string;

function output(t: TestContext): { read: () => string } {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return { read: () => lines.join(String.fromCharCode(10)) };
}

function config(extra: Record<string, unknown>): VigylConfig {
  return VigylConfigSchema.parse({
    workspace_root: workspace,
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'sk-test' },
    slack: { enabled: false },
    ...extra,
  });
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-m15-'));
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl certs', () => {
  it('says how to configure it when no hosts are set', async (t) => {
    const out = output(t);
    assert.equal(await certs({ loadConfig: () => config({}) }), 0);
    assert.match(out.read(), /No hosts in cert_watch.hosts/);
  });

  it('prints the table and exits 1 when something is due', async (t) => {
    const out = output(t);
    const cfg = config({ cert_watch: { hosts: ['a.example.com', 'b.example.com:8443'] } });
    const code = await certs({
      loadConfig: () => cfg,
      rows: async () => [
        { host: 'a.example.com', port: 443, cert: { validTo: '2027-06-01T00:00:00.000Z', issuer: "Let's Encrypt", nameMatches: true, trusted: true }, certDaysLeft: 158, domain: 'example.com', domainExpires: '2027-01-10T00:00:00.000Z', domainDaysLeft: 16 },
        { host: 'b.example.com', port: 8443, error: 'connect ECONNREFUSED' },
      ],
    });
    assert.equal(code, 1);
    const text = out.read();
    assert.match(text, /HOST +CERT EXPIRES +DAYS +ISSUER/);
    assert.match(text, /a.example.com +2027-06-01 +158 +Let's Encrypt +ok +yes +2027-01-10 +16/);
    assert.match(text, /b.example.com:8443 +error: connect ECONNREFUSED/);
  });

  it('exits 0 when everything is far from expiry', async (t) => {
    output(t);
    const cfg = config({ cert_watch: { hosts: ['a.example.com'] } });
    const code = await certs({
      loadConfig: () => cfg,
      rows: async () => [{ host: 'a.example.com', port: 443, cert: { validTo: '2027-06-01T00:00:00.000Z', nameMatches: true, trusted: true }, certDaysLeft: 158 }],
    });
    assert.equal(code, 0);
  });
});

describe('vigyl backup verify', () => {
  it('says how to configure it when there are no jobs', async (t) => {
    const out = output(t);
    assert.equal(await backupVerify(undefined, { loadConfig: () => config({}) }), 0);
    assert.match(out.read(), /No jobs in backup_verify.jobs/);
  });

  it('runs the real verifier: a missing dump fails, and the run is recorded', async (t) => {
    const out = output(t);
    const cfg = config({ backup_verify: { jobs: [{ name: 'main', file: 'backups/db-*.dump' }] } });
    fs.mkdirSync(path.join(workspace, 'backups'));
    assert.equal(await backupVerify(undefined, { loadConfig: () => cfg }), 1);
    assert.match(out.read(), /FAIL main/);
    assert.match(out.read(), /no file matches backups[/]db-[*].dump/);
    assert.ok(fs.existsSync(path.join(workspace, '.vigyl', 'backup-verify.json')));
  });

  it('refuses an unknown job name', async (t) => {
    const out = output(t);
    const cfg = config({ backup_verify: { jobs: [{ name: 'main', dir: 'backups' }] } });
    assert.equal(await backupVerify('other', { loadConfig: () => cfg }), 1);
    assert.match(out.read(), /No backup job named "other"/);
  });

  it('exits 0 when every job passes', async (t) => {
    output(t);
    const cfg = config({ backup_verify: { jobs: [{ name: 'main', dir: 'backups' }] } });
    const code = await backupVerify('main', {
      loadConfig: () => cfg,
      verify: async () => [{ job: 'main', at: '2026-12-24T00:00:00Z', ok: true, steps: [{ name: 'exists', ok: true, detail: 'x' }] }],
    });
    assert.equal(code, 0);
  });
});
