/**
 * SAML 2.0 sign-in for the local dashboard (Month 8). Enterprise only, off by default.
 *
 * The Month 8 guide used saml2-js (a history of signature-wrapping bugs), put
 * the session token in vigyl://auth?token= and /dashboard?token= URLs, wrote
 * the token and email into an inline script, accepted unsigned and
 * IdP-initiated assertions with no audience, issuer, InResponseTo or replay
 * checks, and made SP certificates with openssl through execSync. This is the
 * opposite shape:
 *
 *   - @node-saml/node-saml (xml-crypto underneath) validates every response:
 *     the assertion must be signed by a configured IdP certificate, exactly one
 *     assertion, audience = our entity id, issuer = the configured one, the
 *     NotBefore/NotOnOrAfter windows with 60 s of skew, and an assertion id is
 *     refused a second time until its NotOnOrAfter has passed.
 *   - only SP-initiated logins. Every AuthnRequest id is bound to a random
 *     RelayState and a browser nonce, lives 5 minutes and is used once. A
 *     response is checked against the ONE request its RelayState names, so an
 *     IdP-initiated response (no InResponseTo) or one answering another
 *     request is refused.
 *   - the ACS never creates the session itself: the IdP's POST is cross-site,
 *     so the browser sends no SameSite cookie with it. It records the result
 *     against the nonce, and /saml/complete (a same-browser GET that does carry
 *     the Lax pre-login cookie) trades the nonce for a session. Nothing secret
 *     or personal is ever in a URL.
 *   - no SP key at all: requests are unsigned and encrypted assertions are not
 *     accepted, so there is no private key to make, store or leak.
 */
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'crypto';
import * as fs from 'fs';
import { SAML, ValidateInResponseTo, type CacheItem, type CacheProvider, type Profile } from '@node-saml/node-saml';
import { isEmailDomain, isSamlEntryPoint, type SamlConfig } from './config';
import { logger, redactSecrets } from './logger';

/** Owners of SAML sessions are `saml:<email>`; no other owner kind starts with it. */
export const SAML_OWNER_PREFIX = 'saml:';
export const EMAIL_NAMEID_FORMAT = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';
const HTTP_REDIRECT_BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';

/** Attribute names an IdP uses for the email address (Okta and Google: email; Entra: the claim URI). */
export const EMAIL_ATTRIBUTES: readonly string[] = [
  'email',
  'mail',
  'urn:oid:0.9.2342.19200300.100.1.3',
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
];

/** An AuthnRequest is answerable this long. */
export const LOGIN_TTL_MS = 5 * 60 * 1000;
/** A validated response must be picked up by /saml/complete this soon. */
export const COMPLETE_TTL_MS = 2 * 60 * 1000;
export const CLOCK_SKEW_MS = 60 * 1000;
const MAX_PENDING = 100;
const MAX_REPLAY_ENTRIES = 10_000;
const MAX_IDP_FILE_BYTES = 1024 * 1024;

const NL = String.fromCharCode(10);
const SPACE_CODES = new Set([9, 10, 13, 32]);
const BASE64_CHAR = new RegExp('^[A-Za-z0-9+/=]$');
const EMAIL_LOCAL = new RegExp("^[a-z0-9._%+'-]{1,64}$");

export class SamlConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SamlConfigError';
  }
}

/** The IdP as the daemon uses it: one entry point, one issuer, its signing certificates as PEM. */
export interface ResolvedIdp {
  entryPoint: string;
  issuer: string;
  certs: string[];
}

export interface SpUrls {
  entityId: string;
  acsUrl: string;
  metadataUrl: string;
  loginUrl: string;
}

/** The SP side is derived, never configured: the dashboard's own loopback address. */
export function spUrls(port: number): SpUrls {
  const origin = 'http://127.0.0.1:' + port;
  return {
    entityId: origin + '/saml/metadata',
    acsUrl: origin + '/saml/acs',
    metadataUrl: origin + '/saml/metadata',
    loginUrl: origin + '/saml/login',
  };
}

// ---------------------------------------------------------------------------
// IdP certificates and metadata
// ---------------------------------------------------------------------------

function isSpace(char: string | undefined): boolean {
  return char !== undefined && SPACE_CODES.has(char.charCodeAt(0));
}

function base64Only(text: string): string {
  let out = '';
  for (const char of text) {
    if (BASE64_CHAR.test(char)) out += char;
    else if (!isSpace(char)) throw new SamlConfigError('a certificate holds characters that are not base64');
  }
  return out;
}

/** A base64 DER certificate as PEM, after checking it parses as X.509. */
function certificateToPem(base64: string): string {
  const body = base64Only(base64);
  if (body === '') throw new SamlConfigError('an empty certificate');
  try {
    new X509Certificate(Buffer.from(body, 'base64'));
  } catch {
    throw new SamlConfigError('a certificate that does not parse as X.509');
  }
  const lines: string[] = [];
  for (let i = 0; i < body.length; i += 64) lines.push(body.slice(i, i + 64));
  return ['-----BEGIN CERTIFICATE-----', ...lines, '-----END CERTIFICATE-----', ''].join(NL);
}

/** Every CERTIFICATE block in a PEM file, checked. A key or anything else is refused. */
export function pemCertificates(text: string): string[] {
  const begin = '-----BEGIN CERTIFICATE-----';
  const end = '-----END CERTIFICATE-----';
  const certs: string[] = [];
  let at = 0;
  for (;;) {
    const start = text.indexOf(begin, at);
    if (start === -1) break;
    const stop = text.indexOf(end, start + begin.length);
    if (stop === -1) throw new SamlConfigError('a certificate block with no END line');
    certs.push(certificateToPem(text.slice(start + begin.length, stop)));
    at = stop + end.length;
  }
  if (text.includes('PRIVATE KEY')) throw new SamlConfigError('the file holds a private key; give the IdP certificate only');
  if (certs.length === 0) throw new SamlConfigError('no "BEGIN CERTIFICATE" block found');
  return certs;
}

interface XmlTag {
  local: string;
  closing: boolean;
  selfClosing: boolean;
  attrs: Map<string, string>;
  /** Index just after the tag's closing '>'. */
  end: number;
}

function decodeEntities(value: string): string {
  return value.replace(new RegExp('&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);', 'g'), (_match, name: string) => {
    if (name === 'amp') return '&';
    if (name === 'lt') return '<';
    if (name === 'gt') return '>';
    if (name === 'quot') return '"';
    if (name === 'apos') return "'";
    const code = name.startsWith('#x') ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return String.fromCodePoint(code);
  });
}

function parseTag(inner: string, end: number): XmlTag {
  let body = inner;
  const closing = body.startsWith('/');
  if (closing) body = body.slice(1);
  const selfClosing = body.endsWith('/');
  if (selfClosing) body = body.slice(0, -1);
  let k = 0;
  while (k < body.length && !isSpace(body[k])) k++;
  const qname = body.slice(0, k);
  const colon = qname.indexOf(':');
  const local = colon === -1 ? qname : qname.slice(colon + 1);
  const attrs = new Map<string, string>();
  while (k < body.length) {
    while (isSpace(body[k])) k++;
    if (k >= body.length) break;
    const nameStart = k;
    while (k < body.length && body[k] !== '=' && !isSpace(body[k])) k++;
    const name = body.slice(nameStart, k);
    while (isSpace(body[k])) k++;
    if (body[k] !== '=') throw new SamlConfigError('metadata XML: attribute ' + name + ' has no value');
    k++;
    while (isSpace(body[k])) k++;
    const quote = body[k];
    if (quote !== '"' && quote !== "'") throw new SamlConfigError('metadata XML: attribute ' + name + ' is not quoted');
    const close = body.indexOf(quote, k + 1);
    if (close === -1) throw new SamlConfigError('metadata XML: attribute ' + name + ' is not closed');
    const attrColon = name.indexOf(':');
    attrs.set(attrColon === -1 ? name : name.slice(attrColon + 1), decodeEntities(body.slice(k + 1, close)));
    k = close + 1;
  }
  return { local, closing, selfClosing, attrs, end };
}

/**
 * Just enough of an XML reader for IdP metadata, which is a file the operator
 * downloaded from their own IdP: elements, attributes and the text of
 * X509Certificate. A DOCTYPE (where entity tricks live) is refused.
 */
function scanTags(xml: string): XmlTag[] {
  const tags: XmlTag[] = [];
  let i = 0;
  for (;;) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) break;
    const skipTo = (marker: string): number => {
      const at = xml.indexOf(marker, lt);
      if (at === -1) throw new SamlConfigError('metadata XML is cut off');
      return at + marker.length;
    };
    if (xml.startsWith('<!--', lt)) {
      i = skipTo('-->');
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      i = skipTo('?>');
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      i = skipTo(']]>');
      continue;
    }
    if (xml.startsWith('<!', lt)) throw new SamlConfigError('metadata XML with a DOCTYPE is not accepted');
    let j = lt + 1;
    let quote = '';
    for (; j < xml.length; j++) {
      const char = xml[j];
      if (quote !== '') {
        if (char === quote) quote = '';
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        break;
      }
    }
    if (j >= xml.length) throw new SamlConfigError('metadata XML is cut off');
    tags.push(parseTag(xml.slice(lt + 1, j), j + 1));
    i = j + 1;
  }
  return tags;
}

/** Entry point (HTTP-Redirect), entity id and signing certificates from IdP metadata XML. */
export function parseIdpMetadata(xml: string): ResolvedIdp {
  const tags = scanTags(xml);
  const entities = tags.filter((tag) => tag.local === 'EntityDescriptor' && !tag.closing);
  if (entities.length !== 1) {
    throw new SamlConfigError('the metadata must describe exactly one IdP (found ' + entities.length + ' EntityDescriptor elements)');
  }
  const issuer = entities[0]?.attrs.get('entityID') ?? '';
  if (issuer === '') throw new SamlConfigError('the metadata has no entityID');

  let inIdp = false;
  let sawIdp = false;
  let keyUse: string | undefined;
  let entryPoint: string | undefined;
  const certs: string[] = [];
  for (const tag of tags) {
    if (tag.local === 'IDPSSODescriptor') {
      inIdp = !tag.closing && !tag.selfClosing;
      if (!tag.closing) sawIdp = true;
      continue;
    }
    if (!inIdp) continue;
    if (tag.local === 'KeyDescriptor') {
      keyUse = tag.closing || tag.selfClosing ? undefined : (tag.attrs.get('use') ?? 'any');
      continue;
    }
    if (tag.local === 'X509Certificate' && !tag.closing && !tag.selfClosing && keyUse !== undefined && keyUse !== 'encryption') {
      const next = xml.indexOf('<', tag.end);
      certs.push(certificateToPem(xml.slice(tag.end, next === -1 ? xml.length : next)));
      continue;
    }
    if (tag.local === 'SingleSignOnService' && !tag.closing && entryPoint === undefined) {
      if (tag.attrs.get('Binding') === HTTP_REDIRECT_BINDING) entryPoint = tag.attrs.get('Location');
    }
  }
  if (!sawIdp) throw new SamlConfigError('the metadata has no IDPSSODescriptor (is it the IdP metadata, not an SP one?)');
  if (entryPoint === undefined) throw new SamlConfigError('the metadata has no HTTP-Redirect SingleSignOnService');
  if (!isSamlEntryPoint(entryPoint)) throw new SamlConfigError('the metadata SSO URL is not https');
  if (certs.length === 0) throw new SamlConfigError('the metadata has no signing certificate');
  return { entryPoint, issuer, certs };
}

function readIdpFile(file: string, readFile: (file: string) => string): string {
  try {
    const text = readFile(file);
    if (text.length > MAX_IDP_FILE_BYTES) throw new SamlConfigError(file + ' is larger than 1 MB');
    return text;
  } catch (err) {
    if (err instanceof SamlConfigError) throw err;
    throw new SamlConfigError('could not read ' + file + ': ' + (err instanceof Error ? err.message : String(err)));
  }
}

/** Read the IdP's files the way the config names them. Throws SamlConfigError with a readable reason. */
export function resolveIdp(
  idp: SamlConfig['idp'],
  readFile: (file: string) => string = (file) => fs.readFileSync(file, 'utf-8'),
): ResolvedIdp {
  if (idp.metadata_file !== undefined) {
    return parseIdpMetadata(readIdpFile(idp.metadata_file, readFile));
  }
  if (idp.entry_point === undefined || idp.issuer === undefined || idp.cert_file === undefined) {
    throw new SamlConfigError('saml.idp needs metadata_file, or entry_point + issuer + cert_file');
  }
  return { entryPoint: idp.entry_point, issuer: idp.issuer, certs: pemCertificates(readIdpFile(idp.cert_file, readFile)) };
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

/** Lower-cased and checked, or undefined. One @, a plain local part, a real domain. */
export function normalizeEmail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const email = raw.trim().toLowerCase();
  if (email.length > 254) return undefined;
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@')) return undefined;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (!EMAIL_LOCAL.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return undefined;
  if (!isEmailDomain(domain)) return undefined;
  return email;
}

/** The email from an emailAddress-format NameID, else from the one standard email attribute. */
export function emailFromProfile(profile: Profile): string | undefined {
  if (profile.nameIDFormat === EMAIL_NAMEID_FORMAT) {
    const fromNameId = normalizeEmail(profile.nameID);
    if (fromNameId !== undefined) return fromNameId;
  }
  for (const name of EMAIL_ATTRIBUTES) {
    // A multi-valued attribute arrives as an array: ambiguous, so not used.
    const fromAttribute = normalizeEmail(profile[name]);
    if (fromAttribute !== undefined) return fromAttribute;
  }
  return undefined;
}

export function emailDomain(email: string): string {
  return email.slice(email.indexOf('@') + 1);
}

// ---------------------------------------------------------------------------
// Request ids, the replay cache and the service
// ---------------------------------------------------------------------------

/** Assertion ids already accepted, each until its NotOnOrAfter (+ skew). */
class ReplayStore {
  private readonly seen = new Map<string, number>();

  saveIfAbsent(key: string, expiresAtMs: number): boolean {
    const now = Date.now();
    const existing = this.seen.get(key);
    if (existing !== undefined && existing > now) return false;
    if (this.seen.size >= MAX_REPLAY_ENTRIES) {
      for (const [k, until] of this.seen) if (until <= now) this.seen.delete(k);
      // Still full: refuse rather than forget an id that might come back.
      if (this.seen.size >= MAX_REPLAY_ENTRIES) return false;
    }
    this.seen.set(key, expiresAtMs);
    return true;
  }
}

/**
 * The cache node-saml checks InResponseTo against, holding exactly one
 * request id: the one this response's RelayState was issued with. Any other
 * InResponseTo (another pending request, or none) is unknown to it.
 */
class BoundRequestCache implements CacheProvider {
  consumed = false;
  private gone = false;

  constructor(
    private readonly expected: { id: string; createdAtIso: string } | undefined,
    private readonly replay: ReplayStore,
  ) {}

  private matches(key: string | null): boolean {
    return this.expected !== undefined && !this.gone && key === this.expected.id;
  }

  async saveAsync(_key: string, value: string): Promise<CacheItem | null> {
    // AuthnRequests are recorded by SamlService.startLogin, bound to their RelayState.
    return { value, createdAt: Date.now() };
  }

  async getAsync(key: string): Promise<string | null> {
    return this.matches(key) && this.expected !== undefined ? this.expected.createdAtIso : null;
  }

  async consumeAsync(key: string): Promise<string | null> {
    if (!this.matches(key) || this.expected === undefined) return null;
    this.gone = true;
    this.consumed = true;
    return this.expected.createdAtIso;
  }

  async removeAsync(key: string | null): Promise<string | null> {
    if (!this.matches(key) || this.expected === undefined) return null;
    this.gone = true;
    return this.expected.createdAtIso;
  }

  async saveIfAbsentAsync(key: string, _value: string, expiresAtMs: number): Promise<boolean> {
    return this.replay.saveIfAbsent(key, expiresAtMs);
  }
}

function hashNonce(nonce: string): string {
  return createHash('sha256').update(nonce, 'utf-8').digest('base64url');
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf-8');
  const right = Buffer.from(b, 'utf-8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** One line for the log: a library error message, capped and redacted. Never the assertion. */
function shortReason(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return String(redactSecrets(text.length > 200 ? text.slice(0, 200) + '...' : text));
}

export type SamlOutcome = { ok: true; email: string } | { ok: false; reason: string };

export interface SamlServiceOptions {
  idp: ResolvedIdp;
  allowedDomains: readonly string[];
  /** Clock for the request and completion windows (tests). node-saml reads the real clock. */
  now?: () => number;
}

interface PendingLogin {
  requestId: string;
  nonceHash: string;
  createdAt: number;
  expiresAt: number;
}

export class SamlService {
  readonly idp: ResolvedIdp;
  private readonly allowed: ReadonlySet<string>;
  private readonly now: () => number;
  private readonly replay = new ReplayStore();
  /** RelayState -> the AuthnRequest it was issued with. */
  private readonly pending = new Map<string, PendingLogin>();
  /** Hash of the browser nonce -> a validated sign-in waiting for /saml/complete. */
  private readonly completed = new Map<string, { email: string; expiresAt: number }>();

  constructor(options: SamlServiceOptions) {
    this.idp = { ...options.idp, certs: [...options.idp.certs] };
    this.allowed = new Set(options.allowedDomains.map((domain) => domain.toLowerCase()));
    this.now = options.now ?? Date.now;
  }

  get idpHost(): string {
    return new URL(this.idp.entryPoint).host;
  }

  private saml(port: number, cache: CacheProvider, requestId?: string): SAML {
    const urls = spUrls(port);
    return new SAML({
      entryPoint: this.idp.entryPoint,
      issuer: urls.entityId,
      callbackUrl: urls.acsUrl,
      audience: urls.entityId,
      idpCert: [...this.idp.certs],
      idpIssuer: this.idp.issuer,
      // The assertion itself must carry a valid signature; a signed Response
      // around an unsigned assertion is not enough.
      wantAssertionsSigned: true,
      wantAuthnResponseSigned: false,
      validateInResponseTo: ValidateInResponseTo.always,
      requestIdExpirationPeriodMs: LOGIN_TTL_MS,
      acceptedClockSkewMs: CLOCK_SKEW_MS,
      rejectReplayedAssertions: true,
      cacheProvider: cache,
      identifierFormat: EMAIL_NAMEID_FORMAT,
      // Entra refuses an exact PasswordProtectedTransport request when the
      // user signed in another way (MFA, Windows); the IdP decides how.
      disableRequestedAuthnContext: true,
      generateUniqueId: () => requestId ?? '_' + randomBytes(20).toString('hex'),
    });
  }

  /** SP metadata to give the IdP: entity id, ACS (HTTP-POST), wants signed assertions, no keys. */
  metadataXml(port: number): string {
    return this.saml(port, new BoundRequestCache(undefined, this.replay)).generateServiceProviderMetadata(null, null);
  }

  private prune(now: number): void {
    for (const [relay, login] of this.pending) if (login.expiresAt <= now) this.pending.delete(relay);
    for (const [hash, done] of this.completed) if (done.expiresAt <= now) this.completed.delete(hash);
  }

  /**
   * A new AuthnRequest. Returns the IdP URL to redirect to and the nonce the
   * browser must hold (in the pre-login cookie) to finish this sign-in.
   */
  async startLogin(port: number): Promise<{ location: string; nonce: string }> {
    const now = this.now();
    this.prune(now);
    const requestId = '_' + randomBytes(20).toString('hex');
    const relayState = randomBytes(24).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const location = await this.saml(port, new BoundRequestCache(undefined, this.replay), requestId).getAuthorizeUrlAsync(
      relayState,
      {},
    );
    this.pending.set(relayState, { requestId, nonceHash: hashNonce(nonce), createdAt: now, expiresAt: now + LOGIN_TTL_MS });
    while (this.pending.size > MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    return { location, nonce };
  }

  /**
   * Validate a POSTed SAMLResponse. The RelayState picks the one request it
   * may answer, and that request is used up whatever the outcome.
   */
  async acceptResponse(port: number, samlResponse: string, relayState: string): Promise<SamlOutcome> {
    const now = this.now();
    const login = this.pending.get(relayState);
    if (login === undefined) return { ok: false, reason: 'no pending sign-in for that RelayState (unknown, already used, or IdP-initiated)' };
    this.pending.delete(relayState);
    if (login.expiresAt <= now) return { ok: false, reason: 'the sign-in request expired (5 minutes)' };

    const cache = new BoundRequestCache(
      { id: login.requestId, createdAtIso: new Date(login.createdAt).toISOString() },
      this.replay,
    );
    let profile: Profile | null;
    try {
      ({ profile } = await this.saml(port, cache).validatePostResponseAsync({ SAMLResponse: samlResponse }));
    } catch (err) {
      return { ok: false, reason: 'the IdP response was refused: ' + shortReason(err) };
    }
    if (profile === null) return { ok: false, reason: 'the response carried no assertion' };
    // node-saml already tied it to the cached id; checked again so a change
    // there cannot quietly accept a response to some other request.
    if (!cache.consumed || profile['inResponseTo'] !== login.requestId) {
      return { ok: false, reason: 'the response does not answer this sign-in request' };
    }
    const email = emailFromProfile(profile);
    if (email === undefined) return { ok: false, reason: 'no email in an emailAddress NameID or an email attribute' };
    if (!this.allowed.has(emailDomain(email))) {
      return { ok: false, reason: 'email domain ' + emailDomain(email) + ' is not in saml.allowed_email_domains' };
    }
    this.completed.set(login.nonceHash, { email, expiresAt: now + COMPLETE_TTL_MS });
    return { ok: true, email };
  }

  /** Trade the browser's nonce for the sign-in validated for it. Single use. */
  complete(nonce: string): SamlOutcome {
    const now = this.now();
    this.prune(now);
    if (nonce === '') return { ok: false, reason: 'no pre-login cookie (cookies blocked, or another browser)' };
    const hash = hashNonce(nonce);
    for (const [key, done] of this.completed) {
      if (!sameText(key, hash)) continue;
      this.completed.delete(key);
      if (done.expiresAt <= now) return { ok: false, reason: 'the sign-in was not completed in time' };
      return { ok: true, email: done.email };
    }
    return { ok: false, reason: 'no validated sign-in for this browser' };
  }
}

/** What the dashboard server needs to offer SAML. */
export interface DashboardSaml {
  service: SamlService;
  /** The effective licence plan, read on every request: a lapsed licence turns SAML off. */
  plan: () => string;
  required: boolean;
  sessionHours: number;
}

/**
 * The dashboard's SAML, or undefined (logged) when it is off or cannot work.
 * The plan is not fixed here: it is checked per request.
 */
export function setupDashboardSaml(
  saml: SamlConfig,
  plan: () => string,
  readFile?: (file: string) => string,
): DashboardSaml | undefined {
  if (!saml.enabled) return undefined;
  let idp: ResolvedIdp;
  try {
    idp = resolveIdp(saml.idp, readFile);
  } catch (err) {
    logger.error('SAML sign-in is off: the IdP settings could not be used', { reason: shortReason(err) });
    return undefined;
  }
  const service = new SamlService({ idp, allowedDomains: saml.allowed_email_domains });
  const current = plan();
  if (current !== 'enterprise') {
    logger.warn('SAML is enabled in the config but the licence plan is ' + current + '; /saml answers 404 until an Enterprise licence is active');
  } else {
    logger.info('SAML sign-in is on for the dashboard', {
      idp: service.idpHost,
      domains: saml.allowed_email_domains.join(','),
    });
  }
  for (const pem of idp.certs) {
    try {
      const cert = new X509Certificate(pem);
      if (Date.parse(cert.validTo) < Date.now()) {
        logger.warn('The IdP signing certificate has expired; most IdPs then sign with a new one. Run: vigyl saml configure', {
          validTo: cert.validTo,
        });
      }
    } catch {
      // Already checked when it was read.
    }
  }
  return { service, plan, required: saml.required, sessionHours: saml.session_hours };
}
