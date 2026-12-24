/**
 * SAML sign-in for the local dashboard. A test IdP lives in this file: an RSA
 * key and a self-signed X.509 certificate made at run time (node:crypto has no
 * certificate builder, so the DER is assembled here), and assertions signed
 * with xml-crypto, the library node-saml itself verifies with. Every refusal
 * the dashboard promises is driven through the real HTTP routes.
 */
import { strict as assert } from 'node:assert';
import { generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import * as zlib from 'node:zlib';
import { SignedXml } from 'xml-crypto';

import { SamlConfigSchema, VigylConfigSchema } from './config';
import type { CommandResult } from './daemon';
import { DashboardServer, MAX_ACS_BODY_BYTES, SECURITY_HEADERS, readDashboardToken, type DashboardCommand } from './dashboard';
import { DASHBOARD_OWNER, SIGNED_IN_SECURITY_HEADERS } from './dashboard-shared';
import type { TerminalCommands } from './dashboard-terminal';
import { ApprovalStore } from './hitl';
import {
  EMAIL_NAMEID_FORMAT,
  SamlConfigError,
  SamlService,
  emailFromProfile,
  normalizeEmail,
  parseIdpMetadata,
  pemCertificates,
  resolveIdp,
  setupDashboardSaml,
  spUrls,
  type DashboardSaml,
} from './saml';

const NL = String.fromCharCode(10);

// ---------------------------------------------------------------------------
// A self-signed certificate, built from DER pieces
// ---------------------------------------------------------------------------

function derLength(length: number): Buffer {
  if (length < 128) return Buffer.from([length]);
  const bytes: number[] = [];
  let rest = length;
  while (rest > 0) {
    bytes.unshift(rest & 0xff);
    rest = Math.floor(rest / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

const seq = (...parts: Buffer[]): Buffer => der(0x30, Buffer.concat(parts));

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const bytes = [40 * (parts[0] ?? 0) + (parts[1] ?? 0)];
  for (const part of parts.slice(2)) {
    const chunk: number[] = [part & 0x7f];
    let rest = Math.floor(part / 128);
    while (rest > 0) {
      chunk.unshift((rest & 0x7f) | 0x80);
      rest = Math.floor(rest / 128);
    }
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}

function utcTime(at: Date): Buffer {
  const iso = at.toISOString();
  const text = iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10) + iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19) + 'Z';
  return der(0x17, Buffer.from(text, 'ascii'));
}

function toPem(label: string, body: Buffer): string {
  const base64 = body.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += 64) lines.push(base64.slice(i, i + 64));
  return ['-----BEGIN ' + label + '-----', ...lines, '-----END ' + label + '-----', ''].join(NL);
}

function selfSignedCert(privateKey: KeyObject, publicKey: KeyObject, commonName: string): string {
  const algorithm = seq(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
  const name = seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from(commonName, 'utf-8')))));
  const now = Date.now();
  const validity = seq(utcTime(new Date(now - 24 * 3600_000)), utcTime(new Date(now + 365 * 24 * 3600_000)));
  const serial = randomBytes(8);
  // Positive and minimal: a leading 0x00 byte is invalid DER, and OpenSSL refuses it.
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x40;
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    algorithm,
    name,
    validity,
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const signature = sign('sha256', tbs, privateKey);
  return toPem('CERTIFICATE', seq(tbs, algorithm, der(0x03, Buffer.concat([Buffer.from([0]), signature]))));
}

interface TestIdp {
  issuer: string;
  entryPoint: string;
  privatePem: string;
  certPem: string;
}

function makeIdp(issuer = 'http://idp.test/entity'): TestIdp {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    issuer,
    entryPoint: 'https://idp.test/sso',
    privatePem: String(privateKey.export({ type: 'pkcs8', format: 'pem' })),
    certPem: selfSignedCert(privateKey, publicKey, 'Vigyl test IdP'),
  };
}

// ---------------------------------------------------------------------------
// Responses the test IdP sends
// ---------------------------------------------------------------------------

const xmlText = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

interface AssertionOptions {
  issuer: string;
  audience: string;
  acsUrl: string;
  /** null leaves InResponseTo out entirely (an IdP-initiated response). */
  inResponseTo: string | null;
  email: string;
  nameIdFormat?: string;
  attributes?: Record<string, string>;
  notBefore?: Date;
  notOnOrAfter?: Date;
  assertionId?: string;
}

function assertionXml(o: AssertionOptions): string {
  const now = new Date();
  const notBefore = (o.notBefore ?? new Date(now.getTime() - 30_000)).toISOString();
  const notOnOrAfter = (o.notOnOrAfter ?? new Date(now.getTime() + 5 * 60_000)).toISOString();
  const irt = o.inResponseTo === null ? '' : ' InResponseTo="' + xmlText(o.inResponseTo) + '"';
  const attributes = Object.entries(o.attributes ?? {});
  return [
    '<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="' + (o.assertionId ?? '_a' + randomBytes(16).toString('hex')) + '" Version="2.0" IssueInstant="' + now.toISOString() + '">',
    '<saml:Issuer>' + xmlText(o.issuer) + '</saml:Issuer>',
    '<saml:Subject>',
    '<saml:NameID Format="' + (o.nameIdFormat ?? EMAIL_NAMEID_FORMAT) + '">' + xmlText(o.email) + '</saml:NameID>',
    '<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">',
    '<saml:SubjectConfirmationData' + irt + ' NotOnOrAfter="' + notOnOrAfter + '" Recipient="' + xmlText(o.acsUrl) + '"/>',
    '</saml:SubjectConfirmation>',
    '</saml:Subject>',
    '<saml:Conditions NotBefore="' + notBefore + '" NotOnOrAfter="' + notOnOrAfter + '">',
    '<saml:AudienceRestriction><saml:Audience>' + xmlText(o.audience) + '</saml:Audience></saml:AudienceRestriction>',
    '</saml:Conditions>',
    '<saml:AuthnStatement AuthnInstant="' + now.toISOString() + '" SessionIndex="_s1">',
    '<saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext>',
    '</saml:AuthnStatement>',
    attributes.length === 0
      ? ''
      : '<saml:AttributeStatement>' +
        attributes
          .map(([name, value]) => '<saml:Attribute Name="' + xmlText(name) + '"><saml:AttributeValue>' + xmlText(value) + '</saml:AttributeValue></saml:Attribute>')
          .join('') +
        '</saml:AttributeStatement>',
    '</saml:Assertion>',
  ].join('');
}

function signAssertion(xml: string, privatePem: string): string {
  const signer = new SignedXml({
    privateKey: privatePem,
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
  });
  signer.addReference({
    xpath: "//*[local-name(.)='Assertion']",
    transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
  });
  signer.computeSignature(xml, {
    location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: 'after' },
  });
  return signer.getSignedXml();
}

function responseXml(o: { issuer: string; acsUrl: string; inResponseTo: string | null }, assertions: string): string {
  const irt = o.inResponseTo === null ? '' : ' InResponseTo="' + xmlText(o.inResponseTo) + '"';
  return [
    '<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r' + randomBytes(16).toString('hex') + '" Version="2.0" IssueInstant="' + new Date().toISOString() + '" Destination="' + xmlText(o.acsUrl) + '"' + irt + '>',
    '<saml:Issuer>' + xmlText(o.issuer) + '</saml:Issuer>',
    '<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>',
    assertions,
    '</samlp:Response>',
  ].join('');
}

const b64 = (xml: string): string => Buffer.from(xml, 'utf-8').toString('base64');

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  port: number,
  pathname: string,
  options: { method?: string; host?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: options.host ?? '127.0.0.1:' + port, ...(options.headers ?? {}) };
    if (options.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(options.body));
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: options.method ?? 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function cookieFrom(reply: Reply, name: string): string | undefined {
  for (const line of reply.headers['set-cookie'] ?? []) {
    const pair = line.split(';')[0] ?? '';
    if (pair.startsWith(name + '=')) return pair;
  }
  return undefined;
}

/** Every Location header seen in the tests, checked at the end for tokens and emails. */
const locations: string[] = [];

function noteLocation(reply: Reply): void {
  const location = reply.headers['location'];
  if (typeof location === 'string') locations.push(location);
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

let dir: string;
let idp: TestIdp;
let plan: string;
let server: DashboardServer | undefined;
let rows: DashboardCommand[];
let approvals: ApprovalStore<string>;
let ownersSeen: string[];

function fakeCommands(): TerminalCommands {
  return {
    handleCommand: async (text, _progress, options): Promise<CommandResult> => {
      ownersSeen.push(options.owner);
      const approval = approvals.create(text, ['needs a human'], options.owner);
      return {
        status: 'approval_required',
        approvalId: approval.id,
        command: text,
        description: 'Run ' + text,
        isDestructive: false,
        expiresAt: approval.expiresAt,
        reasons: approval.reasons,
      };
    },
    approve: async (id, _progress, options): Promise<CommandResult> => {
      ownersSeen.push(options.owner);
      const claim = approvals.claim(id, options.owner);
      if (!claim.ok) return { status: 'rejected', reason: 'claim failed: ' + claim.failure };
      return { status: 'completed', command: claim.approval.subject, description: 'ran', attempts: 1, exitCode: 0, output: 'ok', patches: [] };
    },
    deny: (id, options) => {
      ownersSeen.push(options.owner);
      return approvals.deny(id, options.owner);
    },
  };
}

function samlOptions(overrides: Partial<{ allowed: string[]; required: boolean; now: () => number }> = {}): DashboardSaml {
  return {
    service: new SamlService({
      idp: { entryPoint: idp.entryPoint, issuer: idp.issuer, certs: pemCertificates(idp.certPem) },
      allowedDomains: overrides.allowed ?? ['example.com'],
      ...(overrides.now === undefined ? {} : { now: overrides.now }),
    }),
    plan: () => plan,
    required: overrides.required ?? false,
    sessionHours: 8,
  };
}

/** null: no SAML at all. */
async function startServer(saml: DashboardSaml | null = samlOptions()): Promise<DashboardServer> {
  server = new DashboardServer({
    port: 0,
    stateDir: path.join(dir, '.vigyl'),
    source: {
      recentCommands: (limit) => rows.slice(0, limit),
      commandsFor: (owner, limit) => rows.filter((row) => row.owner === owner).slice(0, limit),
      readLog: (id) => (rows.some((row) => row.entry.commandId === id) ? { text: 'output of ' + id } : undefined),
      terminal: fakeCommands(),
    },
    ...(saml === null ? {} : { saml }),
  });
  await server.start();
  return server;
}

interface Started {
  requestId: string;
  relayState: string;
  preCookie: string;
  location: string;
}

async function startLogin(port: number): Promise<Started> {
  const reply = await request(port, '/saml/login');
  noteLocation(reply);
  assert.equal(reply.status, 302, reply.body);
  const location = String(reply.headers['location']);
  assert.ok(location.startsWith(idp.entryPoint + '?'), location);
  const url = new URL(location);
  const relayState = url.searchParams.get('RelayState') ?? '';
  const request64 = url.searchParams.get('SAMLRequest') ?? '';
  const authn = zlib.inflateRawSync(Buffer.from(request64, 'base64')).toString('utf-8');
  const idMatch = new RegExp('ID="([^"]+)"').exec(authn);
  assert.ok(idMatch?.[1]);
  assert.ok(!authn.includes('Signature'), 'requests are unsigned');
  const preCookie = cookieFrom(reply, 'vigyl_saml_pre');
  assert.ok(preCookie);
  const setCookie = (reply.headers['set-cookie'] ?? []).join(' ');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Path=[/]saml/);
  return { requestId: idMatch[1], relayState, preCookie, location };
}

function postAcs(port: number, samlResponse: string, relayState: string | undefined, extra: Record<string, string> = {}): Promise<Reply> {
  const form = new URLSearchParams({ SAMLResponse: samlResponse });
  if (relayState !== undefined) form.set('RelayState', relayState);
  return request(port, '/saml/acs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...extra },
    body: form.toString(),
  }).then((reply) => {
    noteLocation(reply);
    return reply;
  });
}

function signedFor(port: number, started: Started, overrides: Partial<AssertionOptions> = {}, key = idp.privatePem): string {
  const urls = spUrls(port);
  const options: AssertionOptions = {
    issuer: idp.issuer,
    audience: urls.entityId,
    acsUrl: urls.acsUrl,
    inResponseTo: started.requestId,
    email: 'Alice@Example.com',
    ...overrides,
  };
  return responseXml(
    { issuer: options.issuer, acsUrl: urls.acsUrl, inResponseTo: options.inResponseTo },
    signAssertion(assertionXml(options), key),
  );
}

interface SignedIn {
  cookie: string;
  csrf: string;
}

/** The whole browser flow: login -> IdP -> ACS -> complete. */
async function signIn(port: number, email: string): Promise<SignedIn> {
  const started = await startLogin(port);
  const acs = await postAcs(port, b64(signedFor(port, started, { email })), started.relayState);
  assert.equal(acs.status, 303, acs.body);
  assert.equal(acs.headers['location'], '/saml/complete');
  assert.equal(acs.headers['set-cookie'], undefined, 'the cross-site POST sets no session');
  const done = await request(port, '/saml/complete', { headers: { Cookie: started.preCookie } });
  noteLocation(done);
  assert.equal(done.status, 200, done.body);
  const cookie = cookieFrom(done, 'vigyl_dashboard');
  assert.ok(cookie, 'a session cookie');
  const page = await request(port, '/terminal', { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  const marker = '<meta name="vigyl-csrf" content="';
  const start = page.body.indexOf(marker);
  const csrf = page.body.slice(start + marker.length, page.body.indexOf('"', start + marker.length));
  return { cookie, csrf };
}

function jsonPost(port: number, pathname: string, session: SignedIn, body: unknown): Promise<Reply> {
  return request(port, pathname, {
    method: 'POST',
    headers: {
      Cookie: session.cookie,
      Origin: 'http://127.0.0.1:' + port,
      'X-Vigyl-CSRF': session.csrf,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

async function resultOf(port: number, session: SignedIn, streamId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 50; i++) {
    const reply = await request(port, '/api/terminal/events?id=' + encodeURIComponent(streamId), { headers: { Cookie: session.cookie } });
    const marker = 'event: result' + NL + 'data: ';
    const at = reply.body.indexOf(marker);
    if (at >= 0) return JSON.parse(reply.body.slice(at + marker.length).split(NL)[0] ?? '{}') as Record<string, unknown>;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('no result');
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigyl-saml-'));
  idp = makeIdp();
  plan = 'enterprise';
  rows = [];
  approvals = new ApprovalStore<string>(300, (subject) => subject);
  ownersSeen = [];
});

afterEach(async () => {
  if (server !== undefined) await server.stop();
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SAML sign-in through the dashboard', () => {
  it('a valid signed login creates a saml:<email> session', async () => {
    const s = await startServer();
    rows.push(
      { owner: 'saml:alice@example.com', entry: { at: 2, userMessage: 'alice request', status: 'completed', commandId: 'aaaaaaaa' } },
      { owner: 'saml:bob@example.com', entry: { at: 1, userMessage: 'bob request', status: 'completed', commandId: 'bbbbbbbb' } },
    );
    const session = await signIn(s.port, 'Alice@Example.com');
    const page = await request(s.port, '/', { headers: { Cookie: session.cookie } });
    assert.equal(page.status, 200);
    assert.match(page.body, /Signed in as alice@example[.]com/);
    assert.match(page.body, /alice request/);
    assert.doesNotMatch(page.body, /bob request/, 'only her own history');
    assert.match(page.body, /action="[/]logout"/);
    assert.equal(page.headers['content-security-policy'], SIGNED_IN_SECURITY_HEADERS['Content-Security-Policy']);
    assert.doesNotMatch(String(page.headers['content-security-policy']), /script-src/);

    // Her own output opens; Bob's is answered like a missing one.
    assert.equal((await request(s.port, '/command/aaaaaaaa', { headers: { Cookie: session.cookie } })).status, 200);
    assert.equal((await request(s.port, '/command/bbbbbbbb', { headers: { Cookie: session.cookie } })).status, 404);

    // Commands run as her.
    const run = await jsonPost(s.port, '/api/terminal/command', session, { text: 'echo hi' });
    assert.equal(run.status, 202);
    await resultOf(s.port, session, (JSON.parse(run.body) as { id: string }).id);
    assert.deepEqual(ownersSeen, ['saml:alice@example.com']);
  });

  it('the completion page sets the session with no token or email in a URL, and no inline script', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const acs = await postAcs(s.port, b64(signedFor(s.port, started)), started.relayState);
    const done = await request(s.port, '/saml/complete', { headers: { Cookie: started.preCookie } });
    assert.equal(acs.status, 303);
    assert.equal(done.status, 200);
    assert.doesNotMatch(done.body, /<script/);
    assert.match(done.body, /http-equiv="refresh" content="0;url=[/]"/);
    assert.equal(done.headers['content-security-policy'], SECURITY_HEADERS['Content-Security-Policy']);
    const setCookie = (done.headers['set-cookie'] ?? []).join(' | ');
    assert.match(setCookie, /vigyl_dashboard=[^;]+; HttpOnly; SameSite=Strict; Path=[/]; Max-Age=28800/);
    assert.match(setCookie, /vigyl_saml_pre=; HttpOnly; SameSite=Lax; Path=[/]saml; Max-Age=0/);
    // The pre-login nonce is single use.
    const again = await request(s.port, '/saml/complete', { headers: { Cookie: started.preCookie } });
    assert.equal(again.status, 403);
  });

  it('a completion needs the browser that started the login', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const acs = await postAcs(s.port, b64(signedFor(s.port, started)), started.relayState);
    assert.equal(acs.status, 303);
    const other = await startLogin(s.port);
    const wrong = await request(s.port, '/saml/complete', { headers: { Cookie: other.preCookie } });
    assert.equal(wrong.status, 403);
    assert.match(wrong.body, /Sign-in failed/);
    const none = await request(s.port, '/saml/complete');
    assert.equal(none.status, 403);
  });

  it('refuses an unsigned assertion', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const urls = spUrls(s.port);
    const unsigned = responseXml(
      { issuer: idp.issuer, acsUrl: urls.acsUrl, inResponseTo: started.requestId },
      assertionXml({ issuer: idp.issuer, audience: urls.entityId, acsUrl: urls.acsUrl, inResponseTo: started.requestId, email: 'alice@example.com' }),
    );
    const reply = await postAcs(s.port, b64(unsigned), started.relayState);
    assert.equal(reply.status, 403);
    assert.match(reply.body, /Sign-in failed/);
    assert.equal(cookieFrom(reply, 'vigyl_dashboard'), undefined);
  });

  it('refuses a signature by another key', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const intruder = makeIdp();
    const reply = await postAcs(s.port, b64(signedFor(s.port, started, {}, intruder.privatePem)), started.relayState);
    assert.equal(reply.status, 403);
  });

  it('refuses signature wrapping: a second, unsigned assertion beside the signed one', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const urls = spUrls(s.port);
    const good = signAssertion(
      assertionXml({ issuer: idp.issuer, audience: urls.entityId, acsUrl: urls.acsUrl, inResponseTo: started.requestId, email: 'alice@example.com' }),
      idp.privatePem,
    );
    const evil = assertionXml({ issuer: idp.issuer, audience: urls.entityId, acsUrl: urls.acsUrl, inResponseTo: started.requestId, email: 'mallory@example.com' });
    const both = responseXml({ issuer: idp.issuer, acsUrl: urls.acsUrl, inResponseTo: started.requestId }, evil + good);
    const reply = await postAcs(s.port, b64(both), started.relayState);
    assert.equal(reply.status, 403);
  });

  it('refuses signature wrapping: the signed assertion moved inside an extension, an unsigned one in its place', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const urls = spUrls(s.port);
    const good = signAssertion(
      assertionXml({ issuer: idp.issuer, audience: urls.entityId, acsUrl: urls.acsUrl, inResponseTo: started.requestId, email: 'alice@example.com' }),
      idp.privatePem,
    );
    const evil = assertionXml({ issuer: idp.issuer, audience: urls.entityId, acsUrl: urls.acsUrl, inResponseTo: started.requestId, email: 'mallory@example.com' });
    const wrapped = responseXml(
      { issuer: idp.issuer, acsUrl: urls.acsUrl, inResponseTo: started.requestId },
      '<samlp:Extensions>' + good + '</samlp:Extensions>' + evil,
    );
    const reply = await postAcs(s.port, b64(wrapped), started.relayState);
    assert.equal(reply.status, 403);
  });

  it('refuses the wrong audience', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const reply = await postAcs(s.port, b64(signedFor(s.port, started, { audience: 'https://other.example/sp' })), started.relayState);
    assert.equal(reply.status, 403);
  });

  it('refuses the wrong issuer', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const reply = await postAcs(s.port, b64(signedFor(s.port, started, { issuer: 'http://evil.test/entity' })), started.relayState);
    assert.equal(reply.status, 403);
  });

  it('refuses an expired assertion', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const past = new Date(Date.now() - 5 * 60_000);
    const reply = await postAcs(
      s.port,
      b64(signedFor(s.port, started, { notBefore: new Date(past.getTime() - 60_000), notOnOrAfter: past })),
      started.relayState,
    );
    assert.equal(reply.status, 403);
  });

  it('refuses an assertion that is not valid yet (beyond 60 s of skew)', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const reply = await postAcs(
      s.port,
      b64(signedFor(s.port, started, { notBefore: new Date(Date.now() + 3 * 60_000), notOnOrAfter: new Date(Date.now() + 10 * 60_000) })),
      started.relayState,
    );
    assert.equal(reply.status, 403);
  });

  it('accepts a NotBefore inside the 60 s skew', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const reply = await postAcs(s.port, b64(signedFor(s.port, started, { notBefore: new Date(Date.now() + 30_000) })), started.relayState);
    assert.equal(reply.status, 303);
  });

  it('refuses an IdP-initiated response (no InResponseTo), with or without a RelayState', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const unsolicited = b64(signedFor(s.port, started, { inResponseTo: null }));
    assert.equal((await postAcs(s.port, unsolicited, undefined)).status, 403);
    assert.equal((await postAcs(s.port, unsolicited, started.relayState)).status, 403);
  });

  it('refuses a replayed assertion, even bound to a fresh request', async () => {
    const s = await startServer();
    const first = await startLogin(s.port);
    const assertionId = '_a' + randomBytes(16).toString('hex');
    const response = b64(signedFor(s.port, first, { assertionId }));
    assert.equal((await postAcs(s.port, response, first.relayState)).status, 303);
    // The same POST again: its request is used up.
    assert.equal((await postAcs(s.port, response, first.relayState)).status, 403);
    // The same assertion id under a new request: the replay cache.
    const second = await startLogin(s.port);
    assert.equal((await postAcs(s.port, b64(signedFor(s.port, second, { assertionId })), second.relayState)).status, 403);
  });

  it('a sign-in request is single use: a second, different signed response to it is refused', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const one = b64(signedFor(s.port, started, { assertionId: '_a' + randomBytes(16).toString('hex') }));
    assert.equal((await postAcs(s.port, one, started.relayState)).status, 303);
    // A fresh assertion id, so the replay cache cannot be what refuses it: only the used-up request can.
    const other = b64(signedFor(s.port, started, { assertionId: '_a' + randomBytes(16).toString('hex'), email: 'mallory@example.com' }));
    assert.equal((await postAcs(s.port, other, started.relayState)).status, 403);
  });

  it('refuses an unknown request id, and one that answers a different pending request', async () => {
    const s = await startServer();
    const a = await startLogin(s.port);
    const b = await startLogin(s.port);
    // Signed for request a, posted with b's RelayState.
    assert.equal((await postAcs(s.port, b64(signedFor(s.port, a)), b.relayState)).status, 403);
    // A made-up request id.
    const c = await startLogin(s.port);
    assert.equal((await postAcs(s.port, b64(signedFor(s.port, { ...c, requestId: '_unknown' })), c.relayState)).status, 403);
    // A made-up RelayState.
    assert.equal((await postAcs(s.port, b64(signedFor(s.port, a)), 'not-a-relay-state')).status, 403);
  });

  it('refuses a request id older than 5 minutes', async () => {
    let clock = Date.now();
    const s = await startServer(samlOptions({ now: () => clock }));
    const started = await startLogin(s.port);
    clock += 5 * 60_000 + 1;
    assert.equal((await postAcs(s.port, b64(signedFor(s.port, started)), started.relayState)).status, 403);
  });

  it('refuses an email domain that is not allowed, and a missing email', async () => {
    const s = await startServer();
    const a = await startLogin(s.port);
    assert.equal((await postAcs(s.port, b64(signedFor(s.port, a, { email: 'alice@evil.com' })), a.relayState)).status, 403);
    const b = await startLogin(s.port);
    assert.equal((await postAcs(s.port, b64(signedFor(s.port, b, { email: 'alice@sub.example.com' })), b.relayState)).status, 403);
    const c = await startLogin(s.port);
    const noEmail = signedFor(s.port, c, { email: 'some-opaque-id', nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent' });
    assert.equal((await postAcs(s.port, b64(noEmail), c.relayState)).status, 403);
  });

  it('takes the email from the standard attribute when the NameID is not an email', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const response = signedFor(s.port, started, {
      email: 'opaque-123',
      nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
      attributes: { 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress': 'Carol@Example.COM' },
    });
    assert.equal((await postAcs(s.port, b64(response), started.relayState)).status, 303);
    const done = await request(s.port, '/saml/complete', { headers: { Cookie: started.preCookie } });
    assert.match(done.body, /Signed in as carol@example[.]com/);
  });

  it('refuses a body that is not a form, and one over the size cap', async () => {
    const s = await startServer();
    const started = await startLogin(s.port);
    const json = await request(s.port, '/saml/acs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ SAMLResponse: 'x', RelayState: started.relayState }),
    });
    assert.equal(json.status, 403);
    const big = await postAcs(s.port, 'A'.repeat(MAX_ACS_BODY_BYTES + 10), started.relayState);
    assert.equal(big.status, 403);
    assert.equal((await request(s.port, '/saml/acs')).status, 405);
  });

  it('answers 404 on every SAML route when the plan is not Enterprise, and drops SAML sessions when it lapses', async () => {
    const s = await startServer();
    const session = await signIn(s.port, 'alice@example.com');
    plan = 'team';
    for (const route of ['/saml/metadata', '/saml/login', '/saml/complete']) {
      assert.equal((await request(s.port, route)).status, 404, route);
    }
    assert.equal((await postAcs(s.port, 'x', 'y')).status, 404);
    assert.equal((await request(s.port, '/', { headers: { Cookie: session.cookie } })).status, 401);
    plan = 'enterprise';
    assert.equal((await request(s.port, '/', { headers: { Cookie: session.cookie } })).status, 401, 'the lapsed session is gone for good');
  });

  it('answers 404 when SAML is not configured', async () => {
    const s = await startServer(null);
    for (const route of ['/saml/metadata', '/saml/login', '/saml/complete']) {
      assert.equal((await request(s.port, route)).status, 404, route);
    }
    const page = await request(s.port, '/');
    assert.equal(page.status, 401);
    assert.equal(page.body, 'Unauthorized. Run: vigyl dashboard');
  });

  it('serves SP metadata with the derived entity id and ACS, no keys', async () => {
    const s = await startServer();
    const reply = await request(s.port, '/saml/metadata');
    assert.equal(reply.status, 200);
    assert.match(String(reply.headers['content-type']), /^application[/]samlmetadata[+]xml/);
    const urls = spUrls(s.port);
    assert.ok(reply.body.includes('entityID="' + urls.entityId + '"'));
    assert.ok(reply.body.includes('Location="' + urls.acsUrl + '"'));
    assert.match(reply.body, /WantAssertionsSigned="true"/);
    assert.doesNotMatch(reply.body, /KeyDescriptor/);
  });

  it('sends a localhost visitor to the 127.0.0.1 login, where the ACS is', async () => {
    const s = await startServer();
    const reply = await request(s.port, '/saml/login', { host: 'localhost:' + s.port });
    noteLocation(reply);
    assert.equal(reply.status, 303);
    assert.equal(reply.headers['location'], 'http://127.0.0.1:' + s.port + '/saml/login');
  });

  it('offers SSO on the 401 page, and with required it goes straight to the IdP', async () => {
    const s = await startServer();
    const page = await request(s.port, '/');
    assert.equal(page.status, 401);
    assert.match(page.body, /href="[/]saml[/]login"/);
    await s.stop();
    const strict = await startServer(samlOptions({ required: true }));
    const reply = await request(strict.port, '/');
    noteLocation(reply);
    assert.equal(reply.status, 303);
    assert.equal(reply.headers['location'], '/saml/login');
  });

  it("user A cannot see or approve user B's pending approval", async () => {
    const s = await startServer();
    const bob = await signIn(s.port, 'bob@example.com');
    const alice = await signIn(s.port, 'alice@example.com');

    const run = await jsonPost(s.port, '/api/terminal/command', bob, { text: 'deploy production' });
    assert.equal(run.status, 202);
    const streamId = (JSON.parse(run.body) as { id: string }).id;
    const result = await resultOf(s.port, bob, streamId);
    const approvalId = (result['approval'] as { id: string }).id;

    // Alice cannot read Bob's stream.
    const peek = await request(s.port, '/api/terminal/events?id=' + encodeURIComponent(streamId), { headers: { Cookie: alice.cookie } });
    assert.equal(peek.status, 404);

    // Nor approve or deny it.
    const steal = await jsonPost(s.port, '/api/terminal/approve', alice, { id: approvalId });
    assert.equal(steal.status, 202);
    const stolen = await resultOf(s.port, alice, (JSON.parse(steal.body) as { id: string }).id);
    assert.equal(stolen['status'], 'rejected');
    assert.match(String(stolen['reason']), /wrong_owner/);
    const deny = await jsonPost(s.port, '/api/terminal/deny', alice, { id: approvalId });
    assert.equal((JSON.parse(deny.body) as { denied: boolean }).denied, false);

    // Bob still can.
    const own = await jsonPost(s.port, '/api/terminal/approve', bob, { id: approvalId });
    const done = await resultOf(s.port, bob, (JSON.parse(own.body) as { id: string }).id);
    assert.equal(done['status'], 'completed');
    assert.deepEqual(ownersSeen, ['saml:bob@example.com', 'saml:alice@example.com', 'saml:alice@example.com', 'saml:bob@example.com']);
  });

  it('signs out with a POST carrying the CSRF token from this origin', async () => {
    const s = await startServer();
    const session = await signIn(s.port, 'alice@example.com');
    const form = (csrf: string): string => new URLSearchParams({ csrf }).toString();
    const headers = { Cookie: session.cookie, 'Content-Type': 'application/x-www-form-urlencoded' };
    const noOrigin = await request(s.port, '/logout', { method: 'POST', headers, body: form(session.csrf) });
    assert.equal(noOrigin.status, 403);
    const badCsrf = await request(s.port, '/logout', {
      method: 'POST',
      headers: { ...headers, Origin: 'http://127.0.0.1:' + s.port },
      body: form('x'.repeat(session.csrf.length)),
    });
    assert.equal(badCsrf.status, 403);
    assert.equal((await request(s.port, '/logout', { headers: { Cookie: session.cookie } })).status, 405);
    const ok = await request(s.port, '/logout', {
      method: 'POST',
      headers: { ...headers, Origin: 'http://127.0.0.1:' + s.port },
      body: form(session.csrf),
    });
    noteLocation(ok);
    assert.equal(ok.status, 303);
    assert.equal(ok.headers['location'], '/');
    assert.equal((await request(s.port, '/', { headers: { Cookie: session.cookie } })).status, 401);
  });

  it("leaves the token-file login unchanged: dashboard:local, everyone's history, the old CSP", async () => {
    const s = await startServer();
    rows.push(
      { owner: 'saml:alice@example.com', entry: { at: 2, userMessage: 'alice request', status: 'completed' } },
      { owner: '12345', entry: { at: 1, userMessage: 'telegram request', status: 'completed' } },
    );
    const record = readDashboardToken(path.join(dir, '.vigyl'));
    assert.ok(record);
    const login = await request(s.port, '/login?token=' + encodeURIComponent(record.token));
    noteLocation(login);
    assert.equal(login.status, 303);
    const cookie = cookieFrom(login, 'vigyl_dashboard');
    assert.ok(cookie);
    assert.match((login.headers['set-cookie'] ?? []).join(''), /HttpOnly; SameSite=Strict; Path=[/]; Max-Age=43200/);
    const page = await request(s.port, '/', { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    assert.match(page.body, /alice request/);
    assert.match(page.body, /telegram request/);
    assert.doesNotMatch(page.body, /Signed in as/);
    assert.equal(page.headers['content-security-policy'], SECURITY_HEADERS['Content-Security-Policy']);
    const terminal = await request(s.port, '/terminal', { headers: { Cookie: cookie } });
    const marker = '<meta name="vigyl-csrf" content="';
    const start = terminal.body.indexOf(marker);
    const csrf = terminal.body.slice(start + marker.length, terminal.body.indexOf('"', start + marker.length));
    const run = await jsonPost(s.port, '/api/terminal/command', { cookie, csrf }, { text: 'echo hi' });
    assert.equal(run.status, 202);
    await resultOf(s.port, { cookie, csrf }, (JSON.parse(run.body) as { id: string }).id);
    assert.deepEqual(ownersSeen, [DASHBOARD_OWNER]);
    // A plan change does not touch it.
    plan = 'free';
    assert.equal((await request(s.port, '/', { headers: { Cookie: cookie } })).status, 200);
  });

  it('never put a token, a nonce or an email in any Location header', () => {
    assert.ok(locations.length > 10, 'the tests above collected redirects');
    for (const location of locations) {
      assert.doesNotMatch(location, /token=/i, location);
      assert.doesNotMatch(location, /@/, location);
      assert.doesNotMatch(location, /example/i, location);
      assert.doesNotMatch(location, /vigyl_saml_pre|nonce/i, location);
    }
  });
});

describe('SAML pieces', () => {
  it('normalizes emails and refuses odd ones', () => {
    assert.equal(normalizeEmail(' Alice@Example.COM '), 'alice@example.com');
    for (const bad of ['', 'alice', '@example.com', 'a@b', 'a@@example.com', 'a b@example.com', '.a@example.com', 'a..b@example.com', 42, ['a@example.com']]) {
      assert.equal(normalizeEmail(bad), undefined, String(bad));
    }
  });

  it('prefers an emailAddress NameID and ignores a multi-valued attribute', () => {
    const base = { issuer: 'i', nameID: 'x@example.com', nameIDFormat: EMAIL_NAMEID_FORMAT };
    assert.equal(emailFromProfile(base), 'x@example.com');
    assert.equal(
      emailFromProfile({ ...base, nameID: 'opaque', nameIDFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent', email: ['a@example.com', 'b@example.com'] as unknown as string }),
      undefined,
    );
    assert.equal(emailFromProfile({ ...base, nameID: 'opaque', nameIDFormat: 'unspecified', mail: 'M@example.com' }), 'm@example.com');
  });

  it('reads IdP metadata: redirect SSO URL, entity id, signing certificates only', () => {
    const signing = makeIdp().certPem;
    const encryption = makeIdp().certPem;
    const body = (pem: string): string => pem.split(NL).filter((line) => line !== '' && !line.startsWith('-----')).join('');
    const xml = [
      '<?xml version="1.0"?>',
      '<!-- from the IdP -->',
      '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="http://www.okta.com/exk1">',
      '<md:IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">',
      '<md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>' + body(signing) + '</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>',
      '<md:KeyDescriptor use="encryption"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>' + body(encryption) + '</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>',
      '<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://post.example/sso"/>',
      '<md:SingleSignOnService Location="https://dev-1.okta.com/app/x/sso/saml?a=1&amp;b=2" Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect"/>',
      '</md:IDPSSODescriptor>',
      '</md:EntityDescriptor>',
    ].join(NL);
    const parsed = parseIdpMetadata(xml);
    assert.equal(parsed.issuer, 'http://www.okta.com/exk1');
    assert.equal(parsed.entryPoint, 'https://dev-1.okta.com/app/x/sso/saml?a=1&b=2');
    assert.equal(parsed.certs.length, 1);
    assert.equal(new X509Certificate(parsed.certs[0] ?? '').fingerprint256, new X509Certificate(signing).fingerprint256);

    assert.throws(() => parseIdpMetadata('<!DOCTYPE x [<!ENTITY a "b">]>' + xml.slice(xml.indexOf('<md:'))), SamlConfigError);
    assert.throws(() => parseIdpMetadata(xml.replace('https://dev-1', 'http://dev-1')), /not https/);
    assert.throws(() => parseIdpMetadata(xml.replace('IDPSSODescriptor', 'SPSSODescriptor').replace('/md:IDPSSODescriptor', '/md:SPSSODescriptor')), /IDPSSODescriptor/);
  });

  it('reads a certificate file and refuses keys or junk', () => {
    const certFile = path.join(dir, 'idp.pem');
    fs.writeFileSync(certFile, idp.certPem);
    const resolved = resolveIdp({ entry_point: idp.entryPoint, issuer: idp.issuer, cert_file: certFile });
    assert.equal(resolved.certs.length, 1);
    assert.throws(() => pemCertificates('hello'), /no "BEGIN CERTIFICATE"/);
    assert.throws(() => pemCertificates(idp.certPem + idp.privatePem), /private key/);
    assert.throws(() => resolveIdp({ entry_point: idp.entryPoint, issuer: idp.issuer, cert_file: path.join(dir, 'missing.pem') }), /could not read/);
  });

  it('setupDashboardSaml: off when disabled, off with a bad file, on otherwise', () => {
    const certFile = path.join(dir, 'idp.pem');
    fs.writeFileSync(certFile, idp.certPem);
    const parse = (raw: unknown) => SamlConfigSchema.parse(raw);
    assert.equal(setupDashboardSaml(parse({}), () => 'enterprise'), undefined);
    const enabled = parse({
      enabled: true,
      idp: { entry_point: idp.entryPoint, issuer: idp.issuer, cert_file: certFile },
      allowed_email_domains: ['Example.com'],
    });
    const on = setupDashboardSaml(enabled, () => 'team');
    assert.ok(on, 'built even on another plan: the plan is checked per request');
    assert.equal(on.sessionHours, 8);
    const broken = setupDashboardSaml(
      parse({ ...enabled, idp: { ...enabled.idp, cert_file: path.join(dir, 'missing.pem') } }),
      () => 'enterprise',
    );
    assert.equal(broken, undefined);
  });
});

describe('saml config', () => {
  const base = (extra: Record<string, unknown> = {}) => ({
    workspace_root: os.tmpdir(),
    telegram: { bot_token: '1:test', allowed_chat_ids: [1] },
    openai: { api_key: 'sk-test' },
    ...extra,
  });

  it('defaults to off', () => {
    assert.deepEqual(VigylConfigSchema.parse(base()).saml, {
      enabled: false,
      idp: {},
      allowed_email_domains: [],
      admin_emails: [],
      required: false,
      session_hours: 8,
    });
  });

  it('needs the IdP and a domain when enabled', () => {
    const ok = {
      enabled: true,
      idp: { entry_point: 'https://idp.example/sso', issuer: 'x', cert_file: '/etc/idp.pem' },
      allowed_email_domains: ['example.com'],
    };
    assert.equal(SamlConfigSchema.safeParse(ok).success, true);
    assert.equal(SamlConfigSchema.safeParse({ enabled: true, idp: { metadata_file: '/etc/idp.xml' }, allowed_email_domains: ['example.com'] }).success, true);
    for (const bad of [
      { ...ok, allowed_email_domains: [] },
      { ...ok, idp: { entry_point: 'https://idp.example/sso', issuer: 'x' } },
      { ...ok, idp: { ...ok.idp, metadata_file: '/etc/idp.xml' } },
      { ...ok, idp: { ...ok.idp, entry_point: 'http://idp.example/sso' } },
      { ...ok, idp: { ...ok.idp, entry_point: 'https://user:pw@idp.example/sso' } },
      { ...ok, idp: { ...ok.idp, cert_file: 'relative.pem' } },
      { ...ok, allowed_email_domains: ['not a domain'] },
      { ...ok, allowed_email_domains: ['localhost'] },
      { ...ok, session_hours: 0 },
      { ...ok, session_hours: 25 },
      { ...ok, extra: true },
    ]) {
      assert.equal(SamlConfigSchema.safeParse(bad).success, false, JSON.stringify(bad));
    }
    assert.equal(SamlConfigSchema.safeParse({ ...ok, idp: { ...ok.idp, entry_point: 'http://127.0.0.1:9000/sso' } }).success, true);
    assert.deepEqual(SamlConfigSchema.parse({ ...ok, allowed_email_domains: [' Example.COM '] }).allowed_email_domains, ['example.com']);
  });

  it('admin_emails: lower-cased email addresses, in an allowed domain', () => {
    const ok = {
      enabled: true,
      idp: { metadata_file: '/etc/idp.xml' },
      allowed_email_domains: ['example.com'],
    };
    assert.deepEqual(SamlConfigSchema.parse(ok).admin_emails, []);
    assert.deepEqual(SamlConfigSchema.parse({ ...ok, admin_emails: [' Alice@Example.COM '] }).admin_emails, ['alice@example.com']);
    for (const bad of [
      ['not-an-email'],
      ['@example.com'],
      ['a@b@example.com'],
      ['.alice@example.com'],
      ['al..ice@example.com'],
      ['alice@localhost'],
      ['alice@other.com'],
      'alice@example.com',
      [1],
    ]) {
      assert.equal(SamlConfigSchema.safeParse({ ...ok, admin_emails: bad }).success, false, JSON.stringify(bad));
    }
    // Disabled with no domains yet: the addresses are still checked, the domain match is not.
    assert.equal(SamlConfigSchema.safeParse({ admin_emails: ['alice@example.com'] }).success, true);
    assert.equal(SamlConfigSchema.safeParse({ admin_emails: ['alice'] }).success, false);
  });
});
