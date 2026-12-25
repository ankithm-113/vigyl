/**
 * Agent identities (part 3, feature 135).
 *
 * Every Vigyl agent has a stable id, `agent:<name>`, and an Ed25519 key pair
 * kept in <workspace>/.vigyl/agents/keys (directory 0700, each file 0600,
 * written atomically). The built-in agents are fixed below; a custom agent
 * (custom-agents.ts) is `agent:custom.<name>`, so a custom agent called
 * "supervisor" can never borrow the supervisor's id, key or passport.
 *
 * The daemon's own signing key (the issuer of short-lived tokens and
 * permission passports) lives beside them as `_issuer.json`. The underscore
 * cannot appear in an agent name, so no agent can be given the issuer's file.
 *
 * What this module does not do, on purpose:
 *   - It never returns or prints a private key. Callers get a signer.
 *   - A key file that others can read, or that does not hold a matching key
 *     pair, is refused, never quietly replaced: replacing the issuer key
 *     would silently invalidate every passport, and replacing an agent key
 *     would hide that someone tampered with it.
 *   - No SPIFFE dependency. The ids are not SPIFFE ids and the keys are not
 *     SVIDs (docs/AGENT-IDENTITY-STATUS.md says why).
 *
 * Outbound identity (X-Vigyl-Agent, and the MCP `_meta` equivalent) is opt-in
 * per server: some APIs reject requests with headers they do not know.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';

export const AGENT_ID_PREFIX = 'agent:';

/**
 * The built-in agents. `executor` is the machine peer that runs shell
 * commands; `gateway` is the MCP gateway (feature 128) for when it exists.
 */
export const BUILTIN_AGENTS = [
  'supervisor',
  'executor',
  'monitor',
  'mcp-guy',
  'investigate',
  'schedules',
  'workflows',
  'playbooks',
  'ci-heal',
  'gateway',
] as const;
export type BuiltinAgent = (typeof BUILTIN_AGENTS)[number];

/** A custom agent's identity name is custom.<its file name>. */
export const CUSTOM_AGENT_PREFIX = 'custom.';

const BUILTIN_NAME = '[a-z0-9-]{1,40}';
const NAME_PATTERN = new RegExp('^(?:' + BUILTIN_NAME + '|custom[.]' + BUILTIN_NAME + ')$');
const ID_PATTERN = new RegExp('^agent:(?:' + BUILTIN_NAME + '|custom[.]' + BUILTIN_NAME + ')$');
const B64URL_32 = new RegExp('^[A-Za-z0-9_-]{43}$');

export const AGENT_KEYS_DIRNAME = 'keys';
export const ISSUER_FILE = '_issuer.json';
export const ISSUER_ID = 'vigyl:issuer';

/** True for an identity name: a built-in shape or custom.<name>. Not whether it exists. */
export function isAgentIdentityName(value: unknown): value is string {
  return typeof value === 'string' && NAME_PATTERN.test(value);
}

export function isBuiltinAgent(value: unknown): value is BuiltinAgent {
  return typeof value === 'string' && (BUILTIN_AGENTS as readonly string[]).includes(value);
}

/** True for `agent:<name>` in the shape this module makes. */
export function isAgentId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

export function agentId(name: string): string {
  if (!isAgentIdentityName(name)) throw new Error('Not an agent name: ' + JSON.stringify(name));
  return AGENT_ID_PREFIX + name;
}

/** The id of a custom agent (custom-agents.ts) by its file name. */
export function customAgentId(name: string): string {
  return agentId(CUSTOM_AGENT_PREFIX + name);
}

/** The name in an agent id, or undefined when it is not one. */
export function agentNameOf(id: string): string | undefined {
  return isAgentId(id) ? id.slice(AGENT_ID_PREFIX.length) : undefined;
}

export function agentKeysDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', 'agents', AGENT_KEYS_DIRNAME);
}

/** The short key id: the first 16 characters of base64url(sha256(raw public key)). */
export function keyIdOf(publicKey: string): string {
  return createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('base64url').slice(0, 16);
}

/** What may be shown about an identity: never the private key. */
export interface AgentIdentity {
  id: string;
  name: string;
  /** Raw Ed25519 public key, base64url (32 bytes). */
  publicKey: string;
  keyId: string;
  createdAt: string;
  builtin: boolean;
}

/** Signs with a key it never hands out. */
export interface Signer {
  readonly id: string;
  readonly keyId: string;
  readonly publicKey: string;
  sign(data: Buffer): Buffer;
}

const KeyFileSchema = z.strictObject({
  version: z.literal(1),
  id: z.string(),
  created_at: z.iso.datetime(),
  jwk: z.strictObject({
    kty: z.literal('OKP'),
    crv: z.literal('Ed25519'),
    x: z.string().regex(B64URL_32),
    d: z.string().regex(B64URL_32),
  }),
});
type KeyFile = z.infer<typeof KeyFileSchema>;

export class AgentKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentKeyError';
  }
}

/** Verify an Ed25519 signature with a raw base64url public key. False on any malformed input. */
export function verifyEd25519(publicKey: string, data: Buffer, signature: Buffer): boolean {
  if (!B64URL_32.test(publicKey) || signature.length !== 64) return false;
  try {
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    return edVerify(null, data, key, signature);
  } catch {
    return false;
  }
}

interface LoadedKey {
  identity: AgentIdentity;
  privateKey: KeyObject;
}

/**
 * The key directory. Keys are created on first use and kept; nothing here
 * rotates or deletes one (`vigyl nhi` suggests a rotation, a person does it).
 */
export class AgentKeyStore {
  readonly dir: string;
  private readonly now: () => Date;
  private readonly cache = new Map<string, LoadedKey>();

  constructor(workspaceRoot: string, options: { now?: () => Date } = {}) {
    this.dir = agentKeysDir(workspaceRoot);
    this.now = options.now ?? (() => new Date());
  }

  private fileFor(name: string): string {
    if (!isAgentIdentityName(name)) throw new AgentKeyError('Not an agent name: ' + JSON.stringify(name));
    return path.join(this.dir, name + '.json');
  }

  /** The identity, created with a fresh key pair if it has none yet. */
  ensure(name: string): AgentIdentity {
    return this.loadOrCreate(this.fileFor(name), agentId(name), name, isBuiltinAgent(name)).identity;
  }

  /** The identity if its key file exists; undefined otherwise. Throws on a bad file. */
  get(name: string): AgentIdentity | undefined {
    const file = this.fileFor(name);
    if (!fs.existsSync(file)) return undefined;
    return this.load(file, agentId(name), name, isBuiltinAgent(name)).identity;
  }

  /** Every built-in agent plus the custom agents named, keys created as needed. */
  list(customAgentNames: readonly string[] = []): AgentIdentity[] {
    const names = [...BUILTIN_AGENTS, ...customAgentNames.map((name) => CUSTOM_AGENT_PREFIX + name)];
    return names.filter((name) => isAgentIdentityName(name)).map((name) => this.ensure(name));
  }

  /** A signer for one agent's key. */
  signer(name: string): Signer {
    const loaded = this.loadOrCreate(this.fileFor(name), agentId(name), name, isBuiltinAgent(name));
    return makeSigner(loaded);
  }

  /** The daemon's own signing key: the issuer of tokens and passports. */
  issuer(): Signer {
    return makeSigner(this.loadOrCreate(path.join(this.dir, ISSUER_FILE), ISSUER_ID, ISSUER_ID, false));
  }

  /** The issuer's public facts, or undefined before it was first used. */
  issuerIdentity(): AgentIdentity | undefined {
    const file = path.join(this.dir, ISSUER_FILE);
    if (!fs.existsSync(file)) return undefined;
    return this.load(file, ISSUER_ID, ISSUER_ID, false).identity;
  }

  private loadOrCreate(file: string, id: string, name: string, builtin: boolean): LoadedKey {
    const cached = this.cache.get(file);
    if (cached !== undefined) return cached;
    if (fs.existsSync(file)) return this.load(file, id, name, builtin);
    const { privateKey } = generateKeyPairSync('ed25519');
    const jwk = privateKey.export({ format: 'jwk' }) as { x?: string; d?: string };
    if (typeof jwk.x !== 'string' || typeof jwk.d !== 'string') throw new AgentKeyError('Could not export the new key');
    const record: KeyFile = { version: 1, id, created_at: this.now().toISOString(), jwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x, d: jwk.d } };
    // Created beside the target and hard-linked into place: link() fails when
    // the name exists, so two processes creating the same key at once end with
    // one key, and the loser reads the winner's file. Never an overwrite.
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(this.dir, 0o700);
    const temporary = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(record, null, 2), { mode: 0o600, flag: 'wx' });
      fs.chmodSync(temporary, 0o600);
      try {
        fs.linkSync(temporary, file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return this.load(file, id, name, builtin);
  }

  private load(file: string, id: string, name: string, builtin: boolean): LoadedKey {
    const cached = this.cache.get(file);
    if (cached !== undefined) return cached;
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new AgentKeyError(path.basename(file) + ' is not a regular file');
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      throw new AgentKeyError(path.basename(file) + ' can be read by other users; fix it with chmod 600 (it was not used)');
    }
    let parsed: KeyFile;
    try {
      const result = KeyFileSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (!result.success) throw new Error('bad shape');
      parsed = result.data;
    } catch {
      throw new AgentKeyError(path.basename(file) + ' is not a valid agent key file (it was not used)');
    }
    if (parsed.id !== id) throw new AgentKeyError(path.basename(file) + ' belongs to ' + parsed.id + ', not ' + id);
    let privateKey: KeyObject;
    try {
      privateKey = createPrivateKey({ key: parsed.jwk, format: 'jwk' });
    } catch {
      throw new AgentKeyError(path.basename(file) + ' does not hold a usable key');
    }
    // The public half is derived, not trusted: a file whose x was swapped would
    // otherwise publish a key that is not the one signing.
    const derived = (createPublicKey(privateKey).export({ format: 'jwk' }) as { x?: string }).x;
    if (derived !== parsed.jwk.x) throw new AgentKeyError(path.basename(file) + ' has a public key that does not match its private key');
    const loaded: LoadedKey = {
      identity: { id, name, publicKey: parsed.jwk.x, keyId: keyIdOf(parsed.jwk.x), createdAt: parsed.created_at, builtin },
      privateKey,
    };
    this.cache.set(file, loaded);
    return loaded;
  }
}

function makeSigner(loaded: LoadedKey): Signer {
  return {
    id: loaded.identity.id,
    keyId: loaded.identity.keyId,
    publicKey: loaded.identity.publicKey,
    sign: (data: Buffer) => edSign(null, data, loaded.privateKey),
  };
}

// ---------------------------------------------------------------------------
// Which agent caused an audit entry
// ---------------------------------------------------------------------------

/**
 * The agent behind an audit entry when the caller did not name one, from the
 * event type. Human-only events (approvals, devices, team, config) get none:
 * the human actor says it all.
 */
export function inferAuditAgent(type: string, detail: Record<string, unknown> | undefined): string | undefined {
  switch (type) {
    case 'command_run':
      return detail !== undefined && typeof detail['tool'] === 'string' ? 'agent:mcp-guy' : 'agent:executor';
    case 'ci_heal':
      return 'agent:ci-heal';
    case 'runbook_step':
      return 'agent:playbooks';
    case 'investigation_refused':
      return 'agent:investigate';
    case 'schedule':
      return 'agent:schedules';
    case 'workflow_run':
    case 'workflow_step':
      return 'agent:workflows';
    case 'second_opinion':
      return 'agent:supervisor';
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Outbound identity
// ---------------------------------------------------------------------------

export const AGENT_HEADER = 'X-Vigyl-Agent';
/** Carries an RFC 8693-style delegation token (sub = the human, act.sub = the agent). */
export const ON_BEHALF_HEADER = 'X-Vigyl-On-Behalf-Of';
/** The same two facts in an MCP request's `_meta`, for stdio servers that have no headers. */
export const MCP_META_AGENT = 'dev.vigyl/agent';
export const MCP_META_DELEGATION = 'dev.vigyl/delegation';

export interface OutboundIdentity {
  agent: string;
  /** A delegation token, only after a human approval. */
  delegation?: string;
}

/** Headers for one outbound HTTP call. Empty unless the server opted in. */
export function agentHeaders(identity: OutboundIdentity | undefined, optIn: boolean): Record<string, string> {
  if (!optIn || identity === undefined || !isAgentId(identity.agent)) return {};
  return {
    [AGENT_HEADER]: identity.agent,
    ...(identity.delegation === undefined ? {} : { [ON_BEHALF_HEADER]: identity.delegation }),
  };
}

/** `_meta` for one MCP tools/call. Undefined unless the server opted in. */
export function agentMeta(identity: OutboundIdentity | undefined, optIn: boolean): Record<string, string> | undefined {
  if (!optIn || identity === undefined || !isAgentId(identity.agent)) return undefined;
  return {
    [MCP_META_AGENT]: identity.agent,
    ...(identity.delegation === undefined ? {} : { [MCP_META_DELEGATION]: identity.delegation }),
  };
}

/** The line approvals show once a person said yes for an agent (feature 137). */
export function approvedForLine(human: string, agent: string | undefined): string {
  return agent === undefined || !isAgentId(agent) ? 'approved by ' + human : 'approved by ' + human + ' for ' + agent;
}
