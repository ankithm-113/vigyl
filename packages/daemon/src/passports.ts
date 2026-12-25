/**
 * Permission passports (part 3, feature 138).
 *
 * A passport is a small signed JSON file that says what one agent may do:
 * which risks (read, write, destructive), optionally which tools (globs) and
 * which requests (regexes), how much autonomy it has, and until when. The
 * daemon's issuer key signs it (agent-identity.ts), so a copy carried to
 * another server is checked there against the keys that server trusts.
 *
 * THE ONE RULE: a passport can only RESTRICT. evaluatePassport() returns
 * 'default' (carry on), 'require_approval' or 'deny'; combineWithPolicy()
 * keeps the stricter of the policy's decision and the passport's, so a
 * passport that allows destructive work never lifts a policy deny or a policy
 * approval, and nothing here touches the blocklist, the HITL rules or the
 * tool gate, which all still run after it. A grant (grants.ts) can lift a
 * policy approval but never a passport's: grants only see policy rules.
 *
 * FAILING CLOSED: an agent whose passport has expired, been revoked, or does
 * not verify (bad signature, unknown issuer, unreadable file) is read-only:
 * anything that is not 'read' is denied. An agent with no passport file at
 * all is unchanged: passports are opt-in per agent.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from './audit-log';
import { agentNameOf, isAgentId, keyIdOf, verifyEd25519, type Signer } from './agent-identity';
import { compilePattern, RISKS, type PolicyDecision, type PolicyRequest, type Risk } from './policy';
import { globPattern } from './two-person';

export const PASSPORT_DIRNAME = 'passports';
export const REVOKED_FILE = 'revoked.json';
export const MAX_PASSPORT_DAYS = 365;
export const MAX_PASSPORT_BYTES = 32 * 1024;
export const AUTONOMY_LEVELS = ['read_only', 'supervised', 'standard'] as const;
export type Autonomy = (typeof AUTONOMY_LEVELS)[number];

const B64URL_32 = new RegExp('^[A-Za-z0-9_-]{43}$');
const B64URL_64 = new RegExp('^[A-Za-z0-9_-]{86}$');
const ID_PATTERN = new RegExp('^pp_[A-Za-z0-9_-]{16}$');

const BodySchema = z.strictObject({
  version: z.literal(1),
  id: z.string().regex(ID_PATTERN),
  agent: z.string().refine((value) => isAgentId(value), 'agent must be agent:<name>'),
  issued_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
  max_autonomy: z.enum(AUTONOMY_LEVELS),
  risks: z.array(z.enum(RISKS)).min(1).max(3),
  tools: z.array(z.string().min(1).max(100)).max(50).optional(),
  requests: z.array(z.string().min(1).max(500)).max(50).optional(),
  issuer: z.strictObject({ key_id: z.string().min(1).max(64), public_key: z.string().regex(B64URL_32) }),
});

const PassportSchema = BodySchema.extend({ signature: z.string().regex(B64URL_64) });

export type PassportBody = z.infer<typeof BodySchema>;
export type Passport = z.infer<typeof PassportSchema>;

export type PassportState =
  | { status: 'none' }
  | { status: 'valid'; passport: Passport }
  | { status: 'expired' | 'revoked' | 'invalid'; reason: string; passport?: Passport };

export interface IssuePassportInput {
  agent: string;
  risks: readonly string[];
  tools?: readonly string[];
  requests?: readonly string[];
  maxAutonomy: Autonomy;
  days: number;
}

function signingBytes(body: PassportBody): Buffer {
  return Buffer.from(canonicalJson(body), 'utf8');
}

function bodyOf(passport: Passport): PassportBody {
  const { signature: _signature, ...body } = passport;
  return body;
}

/** Make and sign a passport. Every pattern is compiled first: a bad one is refused, not stored. */
export function issuePassport(input: IssuePassportInput, signer: Signer, now: Date = new Date()): Passport {
  if (!isAgentId(input.agent)) throw new Error('The agent must be agent:<name> (see vigyl agents identities).');
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > MAX_PASSPORT_DAYS) {
    throw new Error('A passport lasts 1 to ' + MAX_PASSPORT_DAYS + ' days.');
  }
  const risks = [...new Set(input.risks)];
  for (const risk of risks) if (!(RISKS as readonly string[]).includes(risk)) throw new Error('Unknown risk "' + risk + '": use read, write or destructive.');
  for (const source of input.requests ?? []) {
    const compiled = compilePattern(source);
    if (!compiled.ok) throw new Error('Request pattern "' + source.slice(0, 60) + '" ' + compiled.reason + '.');
  }
  const body: PassportBody = {
    version: 1,
    id: 'pp_' + randomBytes(12).toString('base64url'),
    agent: input.agent,
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + input.days * 86_400_000).toISOString(),
    max_autonomy: input.maxAutonomy,
    risks: risks as Risk[],
    ...(input.tools === undefined || input.tools.length === 0 ? {} : { tools: [...input.tools] }),
    ...(input.requests === undefined || input.requests.length === 0 ? {} : { requests: [...input.requests] }),
    issuer: { key_id: signer.keyId, public_key: signer.publicKey },
  };
  const parsed = BodySchema.safeParse(body);
  if (!parsed.success) throw new Error('The passport is not valid: ' + parsed.error.issues.map((issue) => issue.message).join('; '));
  return { ...body, signature: signer.sign(signingBytes(body)).toString('base64url') };
}

export type PassportCheck = { ok: true; passport: Passport } | { ok: false; reason: string };

/**
 * Check a passport's shape, issuer and signature. `trusted` is the list of
 * raw issuer public keys this server accepts (its own first). Expiry and
 * revocation are the store's to judge: this says only "genuine or not".
 */
export function verifyPassport(value: unknown, trusted: readonly string[]): PassportCheck {
  const parsed = PassportSchema.safeParse(value);
  if (!parsed.success) return { ok: false, reason: 'not a valid passport file' };
  const passport = parsed.data;
  if (!trusted.includes(passport.issuer.public_key)) return { ok: false, reason: 'signed by an issuer this server does not trust' };
  if (keyIdOf(passport.issuer.public_key) !== passport.issuer.key_id) return { ok: false, reason: 'issuer key id does not match its key' };
  const signature = Buffer.from(passport.signature, 'base64url');
  if (!verifyEd25519(passport.issuer.public_key, signingBytes(bodyOf(passport)), signature)) return { ok: false, reason: 'the signature does not match' };
  for (const source of passport.requests ?? []) {
    if (!compilePattern(source).ok) return { ok: false, reason: 'has a request pattern that cannot be used' };
  }
  return { ok: true, passport };
}

export function passportsDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', 'agents', PASSPORT_DIRNAME);
}

function writeAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  }
}

/**
 * The passports in force on this server: one file per agent
 * (<agent name>.json) plus the list of revoked passport ids. Read fresh on
 * every call, so an issue or revoke from the CLI applies on the next request.
 */
export class PassportStore {
  readonly dir: string;
  private readonly now: () => Date;

  constructor(workspaceRoot: string, private readonly trusted: () => readonly string[], options: { now?: () => Date } = {}) {
    this.dir = passportsDir(workspaceRoot);
    this.now = options.now ?? (() => new Date());
  }

  fileFor(agent: string): string {
    const name = agentNameOf(agent);
    if (name === undefined) throw new Error('Not an agent id: ' + agent);
    return path.join(this.dir, name + '.json');
  }

  /** Put a verified passport in force for its agent, replacing any earlier one. */
  install(passport: Passport): void {
    const checked = verifyPassport(passport, this.trusted());
    if (!checked.ok) throw new Error('Not installed: the passport is ' + checked.reason + '.');
    writeAtomic(this.fileFor(passport.agent), passport);
  }

  /** Revoke the agent's passport (or a passport by id). Returns the id revoked, or undefined. */
  revoke(agentOrId: string): string | undefined {
    let id: string | undefined;
    if (ID_PATTERN.test(agentOrId)) id = agentOrId;
    else {
      const state = this.state(agentOrId);
      id = state.status === 'none' ? undefined : state.passport?.id;
    }
    if (id === undefined) return undefined;
    const revoked = this.revokedIds();
    if (!revoked.includes(id)) writeAtomic(path.join(this.dir, REVOKED_FILE), [...revoked, id]);
    return id;
  }

  revokedIds(): string[] {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(path.join(this.dir, REVOKED_FILE), 'utf8'));
      return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && ID_PATTERN.test(item)) : [];
    } catch {
      return [];
    }
  }

  /** Every passport file present, with its state. */
  list(): Array<{ agent: string; state: PassportState }> {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((name) => name.endsWith('.json') && name !== REVOKED_FILE).sort();
    } catch {
      return [];
    }
    const out: Array<{ agent: string; state: PassportState }> = [];
    for (const name of names) {
      const agent = 'agent:' + name.slice(0, -'.json'.length);
      if (isAgentId(agent)) out.push({ agent, state: this.state(agent) });
    }
    return out;
  }

  /**
   * The agent's passport state. 'none' only when there is no file; anything
   * wrong with a file that is there (unreadable, too big, bad signature,
   * another agent's passport) is 'invalid', which evaluates as read-only.
   */
  state(agent: string): PassportState {
    if (!isAgentId(agent)) return { status: 'invalid', reason: 'not an agent id' };
    const file = this.fileFor(agent);
    let text: string;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) return { status: 'invalid', reason: 'the passport is not a regular file' };
      if (stat.size > MAX_PASSPORT_BYTES) return { status: 'invalid', reason: 'the passport file is too large' };
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'none' };
      return { status: 'invalid', reason: 'the passport file could not be read' };
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return { status: 'invalid', reason: 'the passport file is not JSON' };
    }
    const checked = verifyPassport(value, this.trusted());
    if (!checked.ok) return { status: 'invalid', reason: 'the passport is ' + checked.reason };
    const passport = checked.passport;
    if (passport.agent !== agent) return { status: 'invalid', reason: 'the passport is for ' + passport.agent, passport };
    if (this.revokedIds().includes(passport.id)) return { status: 'revoked', reason: 'passport ' + passport.id + ' was revoked', passport };
    if (Date.parse(passport.expires_at) <= this.now().getTime()) return { status: 'expired', reason: 'passport ' + passport.id + ' expired ' + passport.expires_at, passport };
    return { status: 'valid', passport };
  }
}

// ---------------------------------------------------------------------------
// Evaluation: restrict only
// ---------------------------------------------------------------------------

export type PassportDecision =
  | { action: 'default' }
  | { action: 'require_approval'; ruleId: string; reason: string }
  | { action: 'deny'; ruleId: string; message: string };

/**
 * What the agent's passport says about one request. Never 'allow': the
 * strongest thing it can return is 'default', which means "the passport adds
 * nothing", and the caller still applies the policy and every gate.
 */
export function evaluatePassport(agent: string, state: PassportState, request: PolicyRequest): PassportDecision {
  if (state.status === 'none') return { action: 'default' };
  if (state.status !== 'valid') {
    if (request.risk === 'read') return { action: 'default' };
    return {
      action: 'deny',
      ruleId: 'passport:' + state.status,
      message: agent + ' is read-only: ' + state.reason + '. Issue a new passport (vigyl passport issue) to change that.',
    };
  }
  const passport = state.passport;
  const ruleId = 'passport:' + passport.id;
  if (!passport.risks.includes(request.risk)) {
    return { action: 'deny', ruleId, message: agent + "'s passport allows only " + passport.risks.join(', ') + ' actions; this one is ' + request.risk + '.' };
  }
  if (request.kind === 'tool' && passport.tools !== undefined) {
    const tool = request.tool ?? '';
    if (!passport.tools.some((glob) => globPattern(glob).test(tool))) {
      return { action: 'deny', ruleId, message: agent + "'s passport does not list the tool " + tool + '.' };
    }
  }
  if (passport.requests !== undefined) {
    const patterns = passport.requests.map((source) => compilePattern(source));
    // A pattern that no longer compiles matches nothing: fail closed.
    if (!patterns.some((compiled) => compiled.ok && compiled.regex.test(request.subject))) {
      return { action: 'deny', ruleId, message: agent + "'s passport does not allow this request." };
    }
  }
  if (request.risk !== 'read') {
    if (passport.max_autonomy === 'read_only') {
      return { action: 'deny', ruleId, message: agent + "'s passport allows it to act only read-only." };
    }
    if (passport.max_autonomy === 'supervised') {
      return { action: 'require_approval', ruleId, reason: agent + "'s passport (" + passport.id + ') says a person approves every change it makes' };
    }
  }
  return { action: 'default' };
}

/**
 * The stricter of the two. A policy deny stands; a passport deny replaces
 * anything weaker; a passport approval is added to the policy's (with no
 * approver restriction of its own). The result is never weaker than
 * `policy`, whatever the passport says.
 */
export function combineWithPolicy(policy: PolicyDecision, passport: PassportDecision): PolicyDecision {
  if (policy.action === 'deny') return policy;
  if (passport.action === 'deny') return { action: 'deny', ruleId: passport.ruleId, message: passport.message };
  if (passport.action === 'default') return policy;
  if (policy.action === 'require_approval') {
    return {
      ...policy,
      ruleIds: [...policy.ruleIds, passport.ruleId],
      reasons: [...policy.reasons, passport.reason],
      approvers: [...policy.approvers, []],
    };
  }
  return {
    action: 'require_approval',
    ruleId: passport.ruleId,
    ruleIds: [passport.ruleId],
    reasons: [passport.reason],
    approvers: [[]],
    grantsUsed: policy.grantsUsed,
  };
}
