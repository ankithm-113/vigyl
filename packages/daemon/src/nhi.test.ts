import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { AgentKeyStore } from './agent-identity';
import { ApiKeyStore } from './api-keys';
import { AuditLog } from './audit-log';
import { buildInventory, formatInventory, nudgesFor } from './nhi';
import { PassportStore, issuePassport } from './passports';
import { TotpStore } from './totp';

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-nhi-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const DAY = 86_400_000;

describe('nudges', () => {
  it('suggests revoking after 30 unused days and rotating after 90', () => {
    const now = new Date('2026-12-25T00:00:00.000Z');
    const ago = (days: number): string => new Date(now.getTime() - days * DAY).toISOString();
    assert.deepEqual(nudgesFor(ago(10), ago(1), now, true), []);
    assert.match(nudgesFor(ago(40), ago(31), now, true).join(' '), /unused for 31 days: consider revoking/);
    assert.match(nudgesFor(ago(40), null, now, true).join(' '), /never used, made 40 days ago/);
    const old = nudgesFor(ago(120), ago(1), now, true);
    assert.equal(old.length, 1);
    assert.match(old[0] as string, /120 days old: rotate it/);
  });
});

describe('the inventory', () => {
  it('lists every kind and never prints a secret', () => {
    const now = new Date();
    const keys = new ApiKeyStore(workspace);
    const created = keys.create({ name: 'ci', scopes: ['commands:run'] });
    const agentKeys = new AgentKeyStore(workspace);
    const agents = agentKeys.list(['deployer']);
    const issuer = agentKeys.issuer();
    const passports = new PassportStore(workspace, () => [issuer.publicKey]);
    passports.install(issuePassport({ agent: 'agent:custom.deployer', risks: ['read', 'destructive'], maxAutonomy: 'supervised', days: 10 }, issuer, now));
    const totp = new TotpStore(workspace);
    const enrolled = totp.enroll('phone-a');
    const log = new AuditLog({ stateDir: path.join(workspace, '.vigyl') });
    log.append({ type: 'device_added', actor: 'owner', target: 'phone-a', outcome: 'success' });
    log.append({ type: 'command_run', actor: 'api:' + created.record.id, target: 'ls', outcome: 'success' });

    // Planted secrets, built at run time: none of them may come out.
    const deviceSecret = 'd'.repeat(8) + 'evicesecret' + 'Z'.repeat(30);
    const envValue = ['gh', 'p', '_'].join('') + 'Q'.repeat(36);
    const privateHalves = fs.readdirSync(agentKeys.dir).map((file) => (JSON.parse(fs.readFileSync(path.join(agentKeys.dir, file), 'utf8')) as { jwk: { d: string } }).jwk.d);
    const secrets = [created.key, deviceSecret, envValue, enrolled.secret, ...privateHalves];

    const items = buildInventory({
      now,
      apiKeys: keys.list(),
      issuer: agentKeys.issuerIdentity(),
      agents,
      passports: passports.list(),
      devices: [{ deviceId: 'phone-a', label: 'Pixel' }],
      servers: [
        { name: 'github', envNames: Object.keys({ GITHUB_TOKEN: envValue, LOG_LEVEL: 'info' }), plugin: false },
        { name: 'azure', envNames: ['AZURE_CLIENT_SECRET', 'AZURE_CLIENT_ID'], plugin: true },
      ],
      totp: totp.list(),
      audit: log.entries(),
    });
    const kinds = new Set(items.map((item) => item.kind));
    for (const kind of ['api_key', 'token_issuer', 'oauth_credential', 'credential_env', 'device_secret', 'totp_secret', 'agent_key', 'passport']) {
      assert.ok(kinds.has(kind as never), kind);
    }
    assert.ok(!items.some((item) => item.id.includes('LOG_LEVEL')), 'a non-credential env name is left out');
    const key = items.find((item) => item.kind === 'api_key');
    assert.equal(key?.risk, 'high');
    assert.ok(key?.lastUsedAt !== null, 'last use comes from the audit log');
    const device = items.find((item) => item.kind === 'device_secret');
    assert.ok(device?.createdAt !== null, 'created comes from device_added');

    const text = formatInventory(items, secrets) + JSON.stringify(items);
    for (const secret of secrets) assert.ok(!text.includes(secret), 'leaked a planted secret');
  });

  it('the backstop removes a value that slipped into a label', () => {
    const now = new Date();
    const leaked = 'S'.repeat(12) + 'leak';
    const text = formatInventory([{ kind: 'api_key', id: 'key_x', label: 'oops ' + leaked, createdAt: now.toISOString(), lastUsedAt: null, risk: 'low', riskReasons: [], nudges: [] }], [leaked]);
    assert.ok(!text.includes(leaked));
  });
});
