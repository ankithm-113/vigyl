/**
 * compliance-export.ts (Month 15, feature 48): the folder, the zip, the
 * chain result, and no planted secret anywhere in either.
 */
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { ApiKeyStore } from './api-keys';
import { AuditLog, auditDir } from './audit-log';
import { COMPLIANCE_FILES, crc32, exportCompliance, writeZip } from './compliance-export';
import { GrantStore } from './grants';
import { addDevice } from './ws-server';

let workspace: string;
let stateDir: string;

/** Read a zip back with only node:zlib: the central directory, then each entry. */
function readZip(file: string): Map<string, Buffer> {
  const data = fs.readFileSync(file);
  const end = data.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'end of central directory');
  const count = data.readUInt16LE(end + 10);
  let at = data.readUInt32LE(end + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i += 1) {
    assert.equal(data.readUInt32LE(at), 0x02014b50);
    const crc = data.readUInt32LE(at + 16);
    const size = data.readUInt32LE(at + 20);
    const nameLength = data.readUInt16LE(at + 28);
    const offset = data.readUInt32LE(at + 42);
    const name = data.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const localName = data.readUInt16LE(offset + 26);
    const localExtra = data.readUInt16LE(offset + 28);
    const body = zlib.inflateRawSync(data.subarray(offset + 30 + localName + localExtra, offset + 30 + localName + localExtra + size));
    assert.equal(crc32(body), crc, name + ' crc');
    out.set(name, body);
    at += 46 + nameLength;
  }
  return out;
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-m15-compliance-')));
  stateDir = path.join(workspace, '.vigyl');
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('writeZip', () => {
  it('round-trips files through deflate with correct CRCs', () => {
    const file = path.join(workspace, 'x.zip');
    writeZip(file, [{ name: 'a/one.txt', data: Buffer.from('hello') }, { name: 'a/two.json', data: Buffer.from('{"x":' + 'y'.repeat(5000).length + '}') }]);
    const files = readZip(file);
    assert.equal(files.get('a/one.txt')?.toString(), 'hello');
    assert.equal(files.get('a/two.json')?.toString(), '{"x":5000}');
  });

  it('computes the standard CRC-32', () => {
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  });
});

describe('exportCompliance', () => {
  it('writes every file, includes the chain result, and leaks none of the planted secrets', async () => {
    // Planted secrets, built at run time so no token-shaped literal is in the source.
    const configSecret = 'cfg' + randomBytes(16).toString('hex');
    const openAiShaped = 'sk-' + 'proj-' + 'Q'.repeat(32);
    const slackShaped = 'xox' + 'b-' + '1'.repeat(12) + '-' + 'z'.repeat(16);
    const botShaped = '1234567' + ':' + 'A'.repeat(35);
    const inviteShaped = 'vgi' + '_' + 'K'.repeat(20);
    const device = await addDevice(workspace, 'Pixel');
    const created = new ApiKeyStore(workspace).create({ name: 'ci', scopes: ['commands:run'] });

    const log = new AuditLog({ stateDir });
    log.append({ type: 'command_run', actor: 'dev-member', target: 'curl -H "x-key: ' + configSecret + '" api', outcome: 'success' });
    log.append({ type: 'approval_requested', actor: '42', target: 'deploy ' + configSecret, outcome: 'pending', detail: { reasons: ['policy rule "x"'] } });
    log.append({ type: 'approval_granted', actor: 'dev-admin', target: 'deploy', outcome: 'success', detail: { note: openAiShaped + ' ' + slackShaped } });
    log.append({ type: 'approval_denied', actor: '42', target: botShaped, outcome: 'denied' });
    log.append({ type: 'team_member_added', actor: 'owner', target: inviteShaped, outcome: 'success' });
    new GrantStore({ stateDir }).create({ user: 'dev-member', scope: 'prod:write', minutes: 30, reason: 'hotfix ' + configSecret }, 'dev-admin');
    fs.writeFileSync(path.join(stateDir, 'policy.json'), JSON.stringify({ version: 1, rules: [{ id: 'x', match: {}, action: 'deny', message: 'ask ' + configSecret }] }));

    // The stored log has the config secret (it was not registered when written): the export must scrub it.
    const stored = log.files().map((name) => fs.readFileSync(path.join(auditDir(stateDir), name), 'utf8')).join('');
    assert.ok(stored.includes(configSecret), 'the planted secret is in the source log');

    const result = exportCompliance({
      workspaceRoot: workspace,
      from: new Date('2000-01-01T00:00:00Z'),
      to: new Date('2100-01-01T00:00:00Z'),
      secrets: [configSecret],
      channels: { telegramChatIds: [42], slackUserIds: ['U1'] },
      now: () => new Date('2026-12-24T12:00:00Z'),
    });

    assert.deepEqual(result.files.map((file) => path.basename(file)), [...COMPLIANCE_FILES]);
    assert.ok(result.zip !== undefined && fs.existsSync(result.zip));
    assert.equal(result.chain.ok, true);
    assert.equal(result.sliceLinked, true);
    assert.equal(result.counts.approvals, 4, 'three approval events and the grant creation');

    const chain = JSON.parse(fs.readFileSync(path.join(result.folder, 'audit-chain.json'), 'utf8')) as { wholeLog: { ok: boolean }; slice: { linked: boolean; entries: number } };
    assert.equal(chain.wholeLog.ok, true);
    assert.equal(chain.slice.linked, true);

    const access = JSON.parse(fs.readFileSync(path.join(result.folder, 'access-review.json'), 'utf8')) as { devices: Array<Record<string, unknown>>; apiKeys: Array<Record<string, unknown>> };
    assert.deepEqual(access.devices, [{ deviceId: device.deviceId, label: 'Pixel' }]);
    assert.deepEqual(access.apiKeys.map((key) => [key['name'], key['scopes']]), [['ci', ['commands:run']]]);
    assert.equal('hash' in (access.apiKeys[0] ?? {}), false);

    const readme = fs.readFileSync(path.join(result.folder, 'README.md'), 'utf8');
    for (const heading of ['CC6', 'CC7', 'CC8', 'A.5', 'A.8', 'not a certification']) assert.ok(readme.includes(heading), heading);

    const planted = [configSecret, openAiShaped, slackShaped, botShaped, inviteShaped, device.secret, created.key, created.key.slice(4)];
    const texts = result.files.map((file) => fs.readFileSync(file, 'utf8'));
    for (const body of readZip(result.zip ?? '').values()) texts.push(body.toString('utf8'));
    for (const text of texts) {
      for (const secret of planted) assert.equal(text.includes(secret), false, 'a planted secret leaked');
    }
  });

  it('reports a broken chain, and only the entries in the range', () => {
    const log = new AuditLog({ stateDir });
    log.append({ type: 'command_run', actor: 'a', target: 'one', outcome: 'success' });
    log.append({ type: 'command_run', actor: 'a', target: 'two', outcome: 'success' });
    const file = path.join(auditDir(stateDir), log.files()[0] ?? '');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"two"', '"TWO"'));
    const result = exportCompliance({
      workspaceRoot: workspace,
      from: new Date('2000-01-01T00:00:00Z'),
      to: new Date('2100-01-01T00:00:00Z'),
      zip: false,
      now: () => new Date('2026-12-24T12:00:00Z'),
    });
    assert.equal(result.chain.ok, false);
    assert.equal(result.sliceLinked, false);
    assert.equal(result.zip, undefined);
    const empty = exportCompliance({ workspaceRoot: workspace, from: new Date('2001-01-01T00:00:00Z'), to: new Date('2001-01-02T00:00:00Z'), zip: false });
    assert.equal(empty.counts.auditEntries, 0);
  });

  it('refuses a range that ends before it starts', () => {
    assert.throws(() => exportCompliance({ workspaceRoot: workspace, from: new Date('2026-12-02'), to: new Date('2026-12-01') }));
  });

  it('writes the evidence 0600', { skip: process.platform === 'win32' }, () => {
    const result = exportCompliance({ workspaceRoot: workspace, from: new Date('2000-01-01'), to: new Date('2100-01-01') });
    for (const file of [...result.files, result.zip ?? '']) assert.equal(fs.statSync(file).mode & 0o777, 0o600, file);
  });
});
