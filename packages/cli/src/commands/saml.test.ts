import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { BillingManager, VigylConfigSchema } from '@vigylx/daemon';
import { samlConfigure, samlDisable, samlStatus } from './saml';

const NL = String.fromCharCode(10);
const KEY = 'fixture-license_ab12';

// A self-signed certificate made at run time (node:crypto has no builder; the DER is assembled here).
function der(tag: number, content: Buffer): Buffer {
  let length: Buffer;
  if (content.length < 128) length = Buffer.from([content.length]);
  else {
    const bytes: number[] = [];
    for (let rest = content.length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest & 0xff);
    length = Buffer.from([0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), length, content]);
}
const seq = (...parts: Buffer[]): Buffer => der(0x30, Buffer.concat(parts));
function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const bytes = [40 * (parts[0] ?? 0) + (parts[1] ?? 0)];
  for (const part of parts.slice(2)) {
    const chunk = [part & 0x7f];
    for (let rest = Math.floor(part / 128); rest > 0; rest = Math.floor(rest / 128)) chunk.unshift((rest & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}
function utc(at: Date): Buffer {
  const iso = at.toISOString();
  return der(0x17, Buffer.from(iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10) + iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19) + 'Z'));
}
function certificate(privateKey: KeyObject, publicKey: KeyObject): string {
  const algorithm = seq(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
  const name = seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from('cli test IdP')))));
  const serial = randomBytes(8);
  // Positive and minimal: a leading 0x00 byte is invalid DER, and OpenSSL refuses it.
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x40;
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    algorithm,
    name,
    seq(utc(new Date(Date.now() - 86_400_000)), utc(new Date(Date.now() + 86_400_000 * 30))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const body = seq(tbs, algorithm, der(0x03, Buffer.concat([Buffer.from([0]), sign('sha256', tbs, privateKey)]))).toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < body.length; i += 64) lines.push(body.slice(i, i + 64));
  return ['-----BEGIN CERTIFICATE-----', ...lines, '-----END CERTIFICATE-----', ''].join(NL);
}

let workspace: string;
let configPath: string;
let certPem: string;
let certBody: string;

function write(config: Record<string, unknown>): void {
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
}
function read(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
}
function output(t: TestContext): () => string {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...args: unknown[]) => { lines.push(args.join(' ')); });
  t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.join(' ')); });
  return () => lines.join(NL);
}
const BASE = (): Record<string, unknown> => ({
  workspace_root: workspace,
  telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
  dashboard: { port: 9100 },
});

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-cli-saml-'));
  configPath = path.join(workspace, 'vigyl.config.json');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  certPem = certificate(privateKey, publicKey);
  certBody = certPem.split(NL).filter((line) => line !== '' && !line.startsWith('-----')).join('');
  fs.writeFileSync(path.join(workspace, 'idp.pem'), certPem);
  write(BASE());
});
afterEach(() => fs.rmSync(workspace, { recursive: true, force: true }));

describe('vigyl saml configure', () => {
  it('writes the saml block from entry point, issuer and certificate, with absolute paths', async (t) => {
    const printed = output(t);
    const code = await samlConfigure(
      { entryPoint: 'https://dev-1.okta.com/app/x/sso/saml', issuer: 'http://www.okta.com/exk1', certFile: path.join(workspace, 'idp.pem'), domain: ['Example.com'] },
      { configPath },
    );
    assert.equal(code, 0, printed());
    const saml = read()['saml'] as Record<string, unknown>;
    assert.deepEqual(saml, {
      enabled: true,
      idp: { entry_point: 'https://dev-1.okta.com/app/x/sso/saml', issuer: 'http://www.okta.com/exk1', cert_file: path.join(workspace, 'idp.pem') },
      allowed_email_domains: ['example.com'],
    });
    assert.ok(printed().includes('http://127.0.0.1:9100/saml/metadata'));
    assert.ok(printed().includes('http://127.0.0.1:9100/saml/acs'));
    // The rest of the file is kept.
    assert.deepEqual((read()['telegram'] as Record<string, unknown>)['allowed_chat_ids'], [1]);
  });

  it('reads a metadata file and resolves a relative path', async (t) => {
    const printed = output(t);
    const xml =
      '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://accounts.google.com/o/saml2?idpid=X">' +
      '<md:IDPSSODescriptor><md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>' +
      certBody +
      '</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>' +
      '<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://accounts.google.com/o/saml2/idp?idpid=X"/>' +
      '</md:IDPSSODescriptor></md:EntityDescriptor>';
    fs.writeFileSync(path.join(workspace, 'google.xml'), xml);
    t.mock.method(process, 'cwd', () => workspace);
    const code = await samlConfigure({ metadataFile: 'google.xml', domain: ['example.com', 'example.org'] }, { configPath });
    assert.equal(code, 0, printed());
    const saml = read()['saml'] as Record<string, unknown>;
    assert.deepEqual(saml['idp'], { metadata_file: path.join(workspace, 'google.xml') });
    assert.deepEqual(saml['allowed_email_domains'], ['example.com', 'example.org']);
    assert.match(printed(), /accounts[.]google[.]com/);
  });

  it('refuses mixed, incomplete or invalid input and leaves the file alone', async (t) => {
    const printed = output(t);
    const before = fs.readFileSync(configPath, 'utf-8');
    const cert = path.join(workspace, 'idp.pem');
    const cases = [
      {},
      { metadataFile: 'x.xml', entryPoint: 'https://idp.example/sso' },
      { entryPoint: 'https://idp.example/sso', issuer: 'x' },
      { entryPoint: 'https://idp.example/sso', issuer: 'x', certFile: cert },
      { entryPoint: 'http://idp.example/sso', issuer: 'x', certFile: cert, domain: ['example.com'] },
      { entryPoint: 'https://idp.example/sso', issuer: 'x', certFile: cert, domain: ['not a domain'] },
      { entryPoint: 'https://idp.example/sso', issuer: 'x', certFile: cert, domain: ['example.com'], sessionHours: '48' },
      { entryPoint: 'https://idp.example/sso', issuer: 'x', certFile: path.join(workspace, 'missing.pem'), domain: ['example.com'] },
      { metadataFile: path.join(workspace, 'idp.pem'), domain: ['example.com'] },
    ];
    for (const flags of cases) {
      assert.equal(await samlConfigure(flags, { configPath }), 1, JSON.stringify(flags));
      assert.equal(fs.readFileSync(configPath, 'utf-8'), before, JSON.stringify(flags));
    }
    fs.writeFileSync(path.join(workspace, 'key.pem'), String(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })));
    assert.equal(
      await samlConfigure({ entryPoint: 'https://idp.example/sso', issuer: 'x', certFile: path.join(workspace, 'key.pem'), domain: ['example.com'] }, { configPath }),
      1,
    );
    assert.equal(fs.readFileSync(configPath, 'utf-8'), before);
    assert.match(printed(), /--domain example[.]com/);
    assert.match(printed(), /private key/);
  });

  it('--admin: lower-cased, validated, kept when not given again', async (t) => {
    const printed = output(t);
    const cert = path.join(workspace, 'idp.pem');
    const direct = { entryPoint: 'https://idp.example/sso', issuer: 'x', certFile: cert, domain: ['example.com'] };
    assert.equal(await samlConfigure({ ...direct, admin: ['Alice@Example.com', 'bob@example.com'] }, { configPath }), 0, printed());
    assert.deepEqual((read()['saml'] as Record<string, unknown>)['admin_emails'], ['alice@example.com', 'bob@example.com']);
    assert.match(printed(), /Team usage admins: alice@example[.]com, bob@example[.]com/);

    // Not given: the list stays as it is.
    assert.equal(await samlConfigure(direct, { configPath }), 0);
    assert.deepEqual((read()['saml'] as Record<string, unknown>)['admin_emails'], ['alice@example.com', 'bob@example.com']);

    const before = fs.readFileSync(configPath, 'utf-8');
    for (const admin of [['alice'], ['@example.com'], ['a@b@example.com'], ['alice@other.com']]) {
      assert.equal(await samlConfigure({ ...direct, admin }, { configPath }), 1, JSON.stringify(admin));
      assert.equal(fs.readFileSync(configPath, 'utf-8'), before, JSON.stringify(admin));
    }
    assert.match(printed(), /saml[.]admin_emails[.]0: .*email address/);
    assert.match(printed(), /not in allowed_email_domains/);
    assert.match(printed(), /--admin alice@example[.]com/);
  });

  it('keeps the existing domains when none are given', async (t) => {
    output(t);
    write({ ...BASE(), saml: { allowed_email_domains: ['example.com'], session_hours: 4 } });
    const code = await samlConfigure({ entryPoint: 'https://idp.example/sso', issuer: 'x', certFile: path.join(workspace, 'idp.pem') }, { configPath });
    assert.equal(code, 0);
    const saml = read()['saml'] as Record<string, unknown>;
    assert.deepEqual(saml['allowed_email_domains'], ['example.com']);
    assert.equal(saml['session_hours'], 4);
  });
});

describe('vigyl saml disable and status', () => {
  it('disable turns it off and keeps the rest of the block', async (t) => {
    output(t);
    write({ ...BASE(), saml: { enabled: true, allowed_email_domains: ['example.com'] } });
    assert.equal(await samlDisable({ configPath }), 0);
    assert.deepEqual(read()['saml'], { enabled: false, allowed_email_domains: ['example.com'] });
  });

  it('status shows the plan, the IdP host and the SP values', async (t) => {
    const printed = output(t);
    const fetch = async (): Promise<Response> => Response.json({ valid: true, plan: 'enterprise', validUntil: '2099-01-01T00:00:00Z' });
    const billing = new BillingManager({ stateDir: path.join(workspace, '.vigyl'), billingUrl: 'https://billing.example', fetch });
    assert.equal((await billing.activateLicense(KEY)).success, true);
    const config = VigylConfigSchema.parse({
      ...BASE(),
      openai: { api_key: 'sk-test' },
      billing: { url: 'https://billing.example' },
      saml: {
        enabled: true,
        idp: { entry_point: 'https://dev-1.okta.com/app/x/sso/saml', issuer: 'http://www.okta.com/exk1', cert_file: path.join(workspace, 'idp.pem') },
        allowed_email_domains: ['example.com'],
      },
    });
    assert.equal(await samlStatus({ loadConfig: () => config, fetch }), 0);
    const withAdmins = VigylConfigSchema.parse({
      ...BASE(),
      openai: { api_key: 'sk-test' },
      saml: { allowed_email_domains: ['example.com'], admin_emails: ['admin@example.com'] },
    });
    assert.equal(await samlStatus({ loadConfig: () => withAdmins, fetch }), 0);
    assert.match(printed(), /Team usage admins: admin@example[.]com/);
    const text = printed();
    assert.match(text, /SAML: .*enabled/);
    assert.match(text, /Licence: ENTERPRISE/);
    assert.match(text, /IdP: dev-1[.]okta[.]com/);
    assert.match(text, /Allowed email domains: example[.]com/);
    assert.match(text, /Team usage admins: [(]none; only this machine/);
    assert.ok(text.includes('http://127.0.0.1:9100/saml/acs'));
    assert.ok(!text.includes(KEY), 'the licence key is never printed');
  });

  it('status says the plan is not enough', async (t) => {
    const printed = output(t);
    const config = VigylConfigSchema.parse({ ...BASE(), openai: { api_key: 'sk-test' }, billing: { url: 'https://billing.example' } });
    assert.equal(await samlStatus({ loadConfig: () => config, fetch: async () => Response.json({ valid: false }) }), 0);
    assert.match(printed(), /Licence: FREE .*needs Enterprise/);
    assert.match(printed(), /IdP: not configured/);
  });
});
