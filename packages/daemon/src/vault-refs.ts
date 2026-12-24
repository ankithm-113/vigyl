/**
 * Secret vault references (Month 15, feature 49).
 *
 * An MCP server's env value may be `${vault:<provider>:<ref>}`:
 *
 *   ${vault:op:op://Prod/Stripe/api key}       1Password CLI (`op read`)
 *   ${vault:vault:secret/payments/stripe#key}  HashiCorp Vault KV v2 (VAULT_ADDR, VAULT_TOKEN)
 *   ${vault:doppler:STRIPE_KEY}                Doppler CLI (`doppler secrets get --plain`)
 *   ${vault:aws-sm:prod/stripe#key}            AWS Secrets Manager GetSecretValue (SigV4)
 *
 * The rules:
 *   - references are checked strictly when the config loads; an unknown
 *     provider or a malformed reference stops startup with a clear message
 *   - a reference is resolved only when a server process is started
 *     (defaultClientFactory in mcp-guy.ts), straight into that child's
 *     environment; the value is never written to disk, the config, the audit
 *     log or the model
 *   - every resolved value joins the logger's redaction set for the life of
 *     the process, so a log line, an integrations.json reason, an audit entry
 *     or a tool result that echoes it shows [REDACTED]
 *   - a reference that cannot be resolved leaves that one server not
 *     configured; the other servers still start
 *
 * CLIs run through execFile with an argument array (no shell), with a timeout
 * and an output cap. HTTP calls never follow redirects, time out, and cap the
 * reply. Error messages name the server, the variable and the provider, never
 * a value.
 */
import { execFile } from 'child_process';
import { createHash, createHmac } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { addRedactedValue, redactRuntimeSecrets } from './logger';
import type { McpServerConfig } from './mcp-guy';

export const VAULT_PROVIDERS = ['op', 'vault', 'doppler', 'aws-sm'] as const;
export type VaultProvider = (typeof VAULT_PROVIDERS)[number];

export const VAULT_PREFIX = '${vault:';
export const RESOLVE_TIMEOUT_MS = 10_000;
export const MAX_SECRET_BYTES = 64 * 1024;

const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);

export type VaultRef =
  | { provider: 'op'; ref: string }
  | { provider: 'vault'; mount: string; path: string; key: string }
  | { provider: 'doppler'; name: string }
  | { provider: 'aws-sm'; secretId: string; key?: string; region?: string };

/** A malformed reference in the config: stops startup. */
export class VaultRefError extends Error {}
/** A reference that could not be resolved: that server is not configured. */
export class VaultResolveError extends Error {}

function charsIn(value: string, allowed: (char: string) => boolean): boolean {
  for (const char of value) if (!allowed(char)) return false;
  return true;
}

const alnum = (c: string): boolean => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');

/** A path segment for op and Vault: letters, digits, _ . - (op also allows spaces); never . or .. */
function segment(value: string, spaces: boolean): boolean {
  if (value.length < 1 || value.length > 100 || value === '.' || value === '..') return false;
  if (value.startsWith(' ') || value.endsWith(' ')) return false;
  return charsIn(value, (c) => alnum(c) || c === '_' || c === '.' || c === '-' || (spaces && c === ' '));
}

const keyName = (value: string): boolean =>
  value.length >= 1 && value.length <= 200 && charsIn(value, (c) => alnum(c) || c === '_' || c === '.' || c === '-');

/** True when the value is written as a vault reference (well formed or not). */
export function looksLikeVaultRef(value: string): boolean {
  return value.includes(VAULT_PREFIX);
}

/** Parse `${vault:<provider>:<ref>}`. Throws VaultRefError with a message that is safe to print. */
export function parseVaultRef(value: string): VaultRef {
  if (!value.startsWith(VAULT_PREFIX) || !value.endsWith('}') || value.indexOf('}') !== value.length - 1) {
    throw new VaultRefError('a vault reference must be the whole value, written ${vault:<provider>:<ref>}');
  }
  const inner = value.slice(VAULT_PREFIX.length, -1);
  const colon = inner.indexOf(':');
  const provider = colon >= 0 ? inner.slice(0, colon) : inner;
  const ref = colon >= 0 ? inner.slice(colon + 1) : '';
  if (!(VAULT_PROVIDERS as readonly string[]).includes(provider)) {
    throw new VaultRefError('unknown vault provider "' + provider.slice(0, 20) + '" (use one of ' + VAULT_PROVIDERS.join(', ') + ')');
  }
  if (ref === '' || ref.length > 2048) throw new VaultRefError('the ' + provider + ' reference is empty or too long');

  switch (provider as VaultProvider) {
    case 'op': {
      const parts = ref.startsWith('op://') ? ref.slice(5).split('/') : [];
      if (parts.length < 3 || parts.length > 4 || !parts.every((p) => segment(p, true))) {
        throw new VaultRefError('an op reference must be op://<vault>/<item>/[<section>/]<field> (letters, digits, spaces, _ . -)');
      }
      return { provider: 'op', ref };
    }
    case 'vault': {
      const hash = ref.lastIndexOf('#');
      const where = hash >= 0 ? ref.slice(0, hash) : '';
      const key = hash >= 0 ? ref.slice(hash + 1) : '';
      const parts = where.split('/');
      if (hash < 0 || parts.length < 2 || !parts.every((p) => segment(p, false)) || !keyName(key)) {
        throw new VaultRefError('a vault reference must be <mount>/<path>#<key> (KV v2; letters, digits, _ . -)');
      }
      return { provider: 'vault', mount: parts[0]!, path: parts.slice(1).join('/'), key };
    }
    case 'doppler': {
      if (ref.length > 128 || !charsIn(ref, (c) => alnum(c) || c === '_') || (ref[0]! >= '0' && ref[0]! <= '9')) {
        throw new VaultRefError('a doppler reference must be a secret name (letters, digits and _)');
      }
      return { provider: 'doppler', name: ref };
    }
    case 'aws-sm': {
      const hash = ref.indexOf('#');
      const secretId = hash >= 0 ? ref.slice(0, hash) : ref;
      const key = hash >= 0 ? ref.slice(hash + 1) : undefined;
      const idOk = secretId.length >= 1 && secretId.length <= 2048 &&
        charsIn(secretId, (c) => alnum(c) || '/_+=.@:-'.includes(c));
      if (!idOk || (key !== undefined && !keyName(key))) {
        throw new VaultRefError('an aws-sm reference must be <secret name or ARN>[#<json key>]');
      }
      let region: string | undefined;
      if (secretId.startsWith('arn:')) {
        const fields = secretId.split(':');
        region = fields[3];
        if (fields.length < 7 || fields[2] !== 'secretsmanager' || !region || !charsIn(region, (c) => alnum(c) || c === '-')) {
          throw new VaultRefError('an aws-sm ARN must be arn:<partition>:secretsmanager:<region>:<account>:secret:<name>');
        }
      }
      return { provider: 'aws-sm', secretId, ...(key !== undefined ? { key } : {}), ...(region ? { region } : {}) };
    }
  }
}

/** For config validation: undefined when the value is fine (or not a vault reference). */
export function vaultRefError(value: string): string | undefined {
  if (!looksLikeVaultRef(value)) return undefined;
  try {
    parseVaultRef(value);
    return undefined;
  } catch (error) {
    return error instanceof VaultRefError ? error.message : 'invalid vault reference';
  }
}

/** Every reference in the configured servers: names and providers only. */
export function vaultRefsIn(servers: readonly Pick<McpServerConfig, 'name' | 'env' | 'enabled'>[]): Array<{ server: string; variable: string; ref: VaultRef }> {
  const out: Array<{ server: string; variable: string; ref: VaultRef }> = [];
  for (const server of servers) {
    if (server.enabled === false) continue;
    for (const [variable, value] of Object.entries(server.env ?? {})) {
      if (typeof value === 'string' && looksLikeVaultRef(value)) out.push({ server: server.name, variable, ref: parseVaultRef(value) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; windowsHide: boolean },
) => Promise<string>;

const realExecFile: ExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { ...options, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });

export interface VaultResolverOptions {
  /** The daemon's environment: VAULT_ADDR, VAULT_TOKEN, AWS_* and what the CLIs need. */
  env: NodeJS.ProcessEnv;
  execFile?: ExecFileFn;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Tests only: the CLI paths to run instead of op and doppler on PATH. */
  commands?: Partial<Record<'op' | 'doppler', string>>;
  /** Tests only: the Secrets Manager endpoint. Never read from the environment. */
  awsSmEndpoint?: string;
}

/** https, or plain http to 127.0.0.1 / [::1] only; no credentials, query or fragment. */
export function checkVaultAddr(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new VaultResolveError('VAULT_ADDR is not a valid URL');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new VaultResolveError('VAULT_ADDR must not contain a user name, password, query or fragment');
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new VaultResolveError('VAULT_ADDR must use https (plain http only for 127.0.0.1 and [::1])');
  }
  let base = url.pathname;
  while (base.endsWith('/')) base = base.slice(0, -1);
  return url.origin + base;
}

/** Drop one trailing line break a CLI adds. */
function chomp(value: string): string {
  let out = value;
  if (out.endsWith(LF)) out = out.slice(0, -1);
  if (out.endsWith(CR)) out = out.slice(0, -1);
  return out;
}

async function runCli(
  name: 'op' | 'doppler',
  args: readonly string[],
  options: VaultResolverOptions,
): Promise<string> {
  const run = options.execFile ?? realExecFile;
  try {
    return chomp(await run(options.commands?.[name] ?? name, args, {
      timeout: options.timeoutMs ?? RESOLVE_TIMEOUT_MS,
      maxBuffer: MAX_SECRET_BYTES,
      env: options.env,
      windowsHide: true,
    }));
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { killed?: boolean; code?: string | number };
    if (e.code === 'ENOENT') throw new VaultResolveError('the ' + name + ' CLI was not found on PATH');
    if (e.killed) throw new VaultResolveError('the ' + name + ' CLI did not answer within ' + Math.round((options.timeoutMs ?? RESOLVE_TIMEOUT_MS) / 1000) + ' seconds');
    // stderr is not relayed: it can echo item names, and a CLI may print more than it should.
    throw new VaultResolveError('the ' + name + ' CLI failed' + (typeof e.code === 'number' ? ' (exit code ' + e.code + ')' : ''));
  }
}

async function fetchCapped(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
  options: VaultResolverOptions,
  service: string,
): Promise<{ status: number; text: string }> {
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? RESOLVE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetcher(url, { ...init, redirect: 'manual', signal: controller.signal });
    } catch {
      throw new VaultResolveError(controller.signal.aborted ? service + ' did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds' : 'could not reach ' + service);
    }
    if (response.status === 0 || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      throw new VaultResolveError(service + ' answered with a redirect; not followed');
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_SECRET_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new VaultResolveError(service + ' reply was too large');
        }
        chunks.push(value);
      }
    }
    return { status: response.status, text: Buffer.concat(chunks).toString('utf8') };
  } finally {
    clearTimeout(timer);
  }
}

// --- AWS SigV4, the part Secrets Manager needs (the daemon has no AWS SDK) ---

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

function rfc3986(value: string): string {
  let out = '';
  for (const byte of Buffer.from(value, 'utf8')) {
    const keep = (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) || (byte >= 48 && byte <= 57) ||
      byte === 45 || byte === 95 || byte === 46 || byte === 126;
    out += keep ? String.fromCharCode(byte) : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

export interface SigV4Input {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  now: number;
}

/** The headers to send, Authorization included (same algorithm as the mcp-servers signer). */
export function signV4(input: SigV4Input): Record<string, string> {
  const url = new URL(input.url);
  const iso = new Date(input.now).toISOString();
  const amzDate = iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10) + 'T' + iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19) + 'Z';
  const day = amzDate.slice(0, 8);
  const out: Record<string, string> = { ...input.headers, 'x-amz-date': amzDate };
  if (input.sessionToken) out['x-amz-security-token'] = input.sessionToken;
  const all = new Map<string, string>([['host', url.host]]);
  for (const [k, v] of Object.entries(out)) all.set(k.toLowerCase(), v.trim().split(' ').filter(Boolean).join(' '));
  const names = [...all.keys()].sort();
  const pairs: Array<[string, string]> = [];
  url.searchParams.forEach((v, k) => pairs.push([rfc3986(k), rfc3986(v)]));
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonicalPath = (url.pathname || '/').split('/').map((s) => rfc3986(rfc3986(decodeURIComponent(s)))).join('/');
  const canonical = [
    input.method.toUpperCase(), canonicalPath, pairs.map(([k, v]) => k + '=' + v).join('&'),
    names.map((n) => n + ':' + all.get(n) + LF).join(''), names.join(';'), sha256Hex(input.body),
  ].join(LF);
  const scope = day + '/' + input.region + '/' + input.service + '/aws4_request';
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join(LF);
  let key: Buffer = createHmac('sha256', 'AWS4' + input.secretAccessKey).update(day).digest();
  for (const part of [input.region, input.service, 'aws4_request']) key = createHmac('sha256', key).update(part).digest();
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  out.Authorization = 'AWS4-HMAC-SHA256 Credential=' + input.accessKeyId + '/' + scope + ', SignedHeaders=' + names.join(';') + ', Signature=' + signature;
  return out;
}

function awsCode(text: string): string {
  try {
    const parsed = JSON.parse(text) as { __type?: unknown } | null;
    const raw = parsed && typeof parsed.__type === 'string' ? parsed.__type : '';
    const code = raw.slice(raw.lastIndexOf('#') + 1);
    return code.length <= 80 && charsIn(code, alnum) ? code : '';
  } catch {
    return '';
  }
}

function pickKey(json: string, key: string, provider: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new VaultResolveError('the ' + provider + ' secret is not JSON, so #' + key + ' cannot be read');
  }
  const value = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[key] : undefined;
  if (typeof value !== 'string') throw new VaultResolveError('the ' + provider + ' secret has no text field "' + key + '"');
  return value;
}

/** Resolve one reference to its value. Throws VaultResolveError (never containing a value). */
export async function resolveVaultRef(ref: VaultRef, options: VaultResolverOptions): Promise<string> {
  const env = options.env;
  switch (ref.provider) {
    case 'op':
      return runCli('op', ['read', '--no-newline', ref.ref], options);
    case 'doppler':
      return runCli('doppler', ['secrets', 'get', ref.name, '--plain'], options);
    case 'vault': {
      const addr = env.VAULT_ADDR?.trim() ?? '';
      const token = env.VAULT_TOKEN?.trim() ?? '';
      if (!addr) throw new VaultResolveError('VAULT_ADDR is not set');
      if (!token) throw new VaultResolveError('VAULT_TOKEN is not set');
      const base = checkVaultAddr(addr);
      const namespace = env.VAULT_NAMESPACE?.trim() ?? '';
      if (namespace && !charsIn(namespace, (c) => alnum(c) || '/_.-'.includes(c))) throw new VaultResolveError('VAULT_NAMESPACE is not a namespace path');
      const url = base + '/v1/' + ref.mount + '/data/' + ref.path;
      const reply = await fetchCapped(url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'X-Vault-Token': token, ...(namespace ? { 'X-Vault-Namespace': namespace } : {}) },
      }, options, 'Vault');
      if (reply.status === 403) throw new VaultResolveError('Vault refused the token (HTTP 403): check VAULT_TOKEN and its policy');
      if (reply.status === 404) throw new VaultResolveError('Vault has no secret at that path (HTTP 404)');
      if (reply.status < 200 || reply.status >= 300) throw new VaultResolveError('Vault answered HTTP ' + reply.status);
      let data: unknown;
      try {
        data = (JSON.parse(reply.text) as { data?: { data?: unknown } })?.data?.data;
      } catch {
        throw new VaultResolveError('Vault returned a reply that is not JSON');
      }
      const value = data && typeof data === 'object' ? (data as Record<string, unknown>)[ref.key] : undefined;
      if (typeof value !== 'string') throw new VaultResolveError('the Vault secret has no text field "' + ref.key + '"');
      return value;
    }
    case 'aws-sm': {
      const region = ref.region ?? env.AWS_REGION?.trim() ?? '';
      const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim() ?? '';
      const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim() ?? '';
      if (!region) throw new VaultResolveError('AWS_REGION is not set (or use the secret ARN)');
      if (!charsIn(region, (c) => alnum(c) || c === '-')) throw new VaultResolveError('AWS_REGION is not a region name');
      if (!accessKeyId || !secretAccessKey) throw new VaultResolveError('AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are needed for aws-sm');
      const url = options.awsSmEndpoint ?? 'https://secretsmanager.' + region + '.amazonaws.com/';
      const body = JSON.stringify({ SecretId: ref.secretId });
      const headers = signV4({
        method: 'POST', url, body, region, service: 'secretsmanager', accessKeyId, secretAccessKey,
        sessionToken: env.AWS_SESSION_TOKEN?.trim() || undefined, now: (options.now ?? Date.now)(),
        headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'secretsmanager.GetSecretValue' },
      });
      const reply = await fetchCapped(url, { method: 'POST', headers, body }, options, 'AWS Secrets Manager');
      if (reply.status < 200 || reply.status >= 300) {
        const code = awsCode(reply.text);
        throw new VaultResolveError('AWS Secrets Manager answered HTTP ' + reply.status + (code ? ' (' + code + ')' : ''));
      }
      let secret: unknown;
      try {
        secret = (JSON.parse(reply.text) as { SecretString?: unknown }).SecretString;
      } catch {
        throw new VaultResolveError('AWS Secrets Manager returned a reply that is not JSON');
      }
      if (typeof secret !== 'string') throw new VaultResolveError('the AWS secret has no SecretString (binary secrets are not supported)');
      return ref.key ? pickKey(secret, ref.key, 'AWS') : secret;
    }
  }
}

/**
 * Replace every vault reference in a server's environment with its value.
 * Called only where a server process is started; the result goes straight to
 * the child and is not kept. Each value joins the logger's redaction set.
 * Throws VaultResolveError naming the server, variable and provider when one
 * cannot be resolved: that server is then not configured.
 */
export async function resolveVaultEnv(
  server: string,
  env: Record<string, string>,
  options: VaultResolverOptions,
): Promise<Record<string, string>> {
  const out = { ...env };
  for (const [variable, value] of Object.entries(env)) {
    if (!looksLikeVaultRef(value)) continue;
    let ref: VaultRef;
    try {
      ref = parseVaultRef(value);
    } catch (error) {
      throw new VaultResolveError(server + ' is not configured: ' + variable + ' has an invalid vault reference: ' + (error as Error).message);
    }
    let secret: string;
    try {
      secret = await resolveVaultRef(ref, options);
    } catch (error) {
      const why = error instanceof VaultResolveError ? error.message : 'resolution failed';
      throw new VaultResolveError(server + ' is not configured: the ' + ref.provider + ' vault reference in ' + variable + ' could not be resolved: ' + why);
    }
    if (secret === '') throw new VaultResolveError(server + ' is not configured: the ' + ref.provider + ' vault reference in ' + variable + ' resolved to an empty value');
    addRedactedValue(secret);
    out[variable] = secret;
  }
  return out;
}

/** A tool result with every resolved secret replaced, so a server echoing one cannot hand it to the model. */
export function scrubResolvedSecrets<T extends { content: Array<{ text?: string }> }>(result: T): T {
  if (!Array.isArray(result?.content)) return result;
  let changed = false;
  const content = result.content.map((part) => {
    if (typeof part?.text !== 'string') return part;
    const text = redactRuntimeSecrets(part.text);
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? { ...result, content } : result;
}

// ---------------------------------------------------------------------------
// vigyl doctor
// ---------------------------------------------------------------------------

/** True when `command` is an executable file on PATH (PATHEXT on Windows). */
export function onPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const exts = platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      try {
        if (fs.statSync(candidate).isFile()) {
          if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
          return true;
        }
      } catch { /* not here */ }
    }
  }
  return false;
}

export interface VaultDoctorOutcome {
  status: 'pass' | 'warn';
  detail: string;
  fix?: string[];
}

/** Names only: which providers are referenced and whether each one's CLI or variables are present. */
export function vaultDoctorOutcome(
  servers: readonly Pick<McpServerConfig, 'name' | 'env' | 'enabled'>[],
  env: NodeJS.ProcessEnv,
  hasCommand: (command: string) => boolean = (command) => onPath(command, env),
): VaultDoctorOutcome {
  let refs: ReturnType<typeof vaultRefsIn>;
  try {
    refs = vaultRefsIn(servers);
  } catch (error) {
    return { status: 'warn', detail: (error as Error).message };
  }
  if (refs.length === 0) return { status: 'pass', detail: 'No vault references in mcp_servers' };
  const set = (name: string): boolean => (env[name] ?? '').trim() !== '';
  const problems: string[] = [];
  const used = new Set(refs.map((r) => r.ref.provider));
  if (used.has('op') && !hasCommand('op')) problems.push('op: the 1Password CLI (op) is not on PATH');
  if (used.has('doppler') && !hasCommand('doppler')) problems.push('doppler: the Doppler CLI is not on PATH');
  if (used.has('vault')) {
    const missing = ['VAULT_ADDR', 'VAULT_TOKEN'].filter((n) => !set(n));
    if (missing.length) problems.push('vault: ' + missing.join(' and ') + ' not set');
  }
  if (used.has('aws-sm')) {
    const missing = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'].filter((n) => !set(n));
    if (refs.some((r) => r.ref.provider === 'aws-sm' && !r.ref.region) && !set('AWS_REGION')) missing.push('AWS_REGION');
    if (missing.length) problems.push('aws-sm: ' + missing.join(', ') + ' not set');
  }
  const summary = refs.length + ' reference(s) via ' + [...used].sort().join(', ');
  if (problems.length === 0) return { status: 'pass', detail: summary + '; providers available (values are read only when a server starts)' };
  return {
    status: 'warn',
    detail: summary + '; the servers using a missing provider will not be configured',
    fix: problems,
  };
}
