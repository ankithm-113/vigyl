/**
 * Part 3, features 135-140 on the command line:
 *
 *   vigyl agents identities            every agent's id and public key
 *   vigyl passport issue|show|verify|revoke|import
 *   vigyl nhi [revoke <id>]            the non-human identity inventory
 *   vigyl device totp enroll|remove|list
 *
 * Nothing here prints a private key, an API key, a device secret or an
 * environment value. The one secret ever shown is a TOTP secret, once, at
 * enrolment, because the person has to put it in their authenticator.
 */
import chalk from 'chalk';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import {
  PASSPORT_AUTONOMY_LEVELS as AUTONOMY_LEVELS,
  AgentKeyStore,
  ApiKeyStore,
  AuditLog,
  ConfigError,
  PassportStore,
  TotpStore,
  agentId,
  audit,
  buildInventory,
  customAgentId,
  formatInventory,
  isAgentId,
  isApiKeyId,
  issuePassport,
  listDevices,
  loadAgents,
  loadConfig,
  verifyPassport,
  type Autonomy,
  type VigylConfig,
} from '@vigylx/daemon';

const NL = String.fromCharCode(10);
const DIGITS = new RegExp('^[0-9]{1,3}$');
const AGENT_NAME = new RegExp('^[a-z0-9-]{1,40}$');

export interface IdentityCommandOptions {
  loadConfig?: () => VigylConfig;
  /** Asks the person to confirm a revocation; resolves true for yes. Tests replace it. */
  confirm?: (question: string) => Promise<boolean>;
}

function configFrom(options: IdentityCommandOptions): VigylConfig | undefined {
  try {
    return (options.loadConfig ?? loadConfig)();
  } catch (err) {
    console.error(chalk.red('✗ ' + (err instanceof ConfigError ? err.message : String(err))));
    return undefined;
  }
}

function stateDir(config: VigylConfig): string {
  return path.join(config.workspace_root, '.vigyl');
}

function trusted(config: VigylConfig, keys: AgentKeyStore): string[] {
  return [keys.issuer().publicKey, ...(config.passports?.trusted_issuers ?? [])];
}

function customNames(config: VigylConfig): string[] {
  try {
    // Every agent file counts, valid or not: an identity is about the name, not whether the file loads today.
    const loaded = loadAgents(config.workspace_root, { configuredModel: '' });
    const skipped = loaded.skipped.map((entry) => path.basename(entry.file, '.json'));
    return [...new Set([...loaded.agents.keys(), ...skipped])].filter((name) => AGENT_NAME.test(name)).sort();
  } catch {
    return [];
  }
}

/** An agent given as agent:<name>, a built-in name, or custom.<name>. */
function resolveAgent(raw: string): string | undefined {
  const value = raw.trim();
  if (isAgentId(value)) return value;
  try {
    return agentId(value);
  } catch {
    try {
      return customAgentId(value);
    } catch {
      return undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// vigyl agents identities
// ---------------------------------------------------------------------------

export function agentsIdentities(options: IdentityCommandOptions = {}): number {
  const config = configFrom(options);
  if (config === undefined) return 1;
  const keys = new AgentKeyStore(config.workspace_root);
  let identities;
  try {
    identities = keys.list(customNames(config));
  } catch (err) {
    console.error(chalk.red('✗ ' + (err as Error).message));
    return 1;
  }
  console.log(chalk.white(identities.length + ' agent identities') + chalk.gray(' (Ed25519 public keys, base64url; private keys stay in ' + keys.dir + ')'));
  console.log('');
  for (const identity of identities) {
    console.log('  ' + chalk.white(identity.id.padEnd(30)) + ' ' + identity.publicKey + chalk.gray('  kid ' + identity.keyId + '  since ' + identity.createdAt));
  }
  const issuer = keys.issuer();
  console.log('');
  console.log('  ' + chalk.white(issuer.id.padEnd(30)) + ' ' + issuer.publicKey + chalk.gray('  kid ' + issuer.keyId + '  signs tokens and passports'));
  console.log('');
  console.log(chalk.gray('  Another server trusts passports from this one when this issuer key is in its passports.trusted_issuers.'));
  return 0;
}

// ---------------------------------------------------------------------------
// vigyl passport ...
// ---------------------------------------------------------------------------

export interface PassportIssueFlags {
  risks?: string;
  tools?: string[];
  requests?: string[];
  autonomy?: string;
  days?: string;
  out?: string;
}

function splitList(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim()).filter((item) => item !== '');
}

export function passportIssue(agentRaw: string, flags: PassportIssueFlags, options: IdentityCommandOptions = {}): number {
  const agent = resolveAgent(agentRaw);
  if (agent === undefined) {
    console.error(chalk.red('✗ Not an agent: ' + agentRaw + ' (see vigyl agents identities)'));
    return 1;
  }
  const autonomy = (flags.autonomy ?? 'supervised') as Autonomy;
  if (!(AUTONOMY_LEVELS as readonly string[]).includes(autonomy)) {
    console.error(chalk.red('✗ --autonomy is one of ' + AUTONOMY_LEVELS.join(', ')));
    return 1;
  }
  const daysText = (flags.days ?? '30').trim();
  if (!DIGITS.test(daysText)) {
    console.error(chalk.red('✗ --days is a whole number of days'));
    return 1;
  }
  const config = configFrom(options);
  if (config === undefined) return 1;
  const keys = new AgentKeyStore(config.workspace_root);
  const store = new PassportStore(config.workspace_root, () => trusted(config, keys));
  let passport;
  try {
    passport = issuePassport({
      agent,
      risks: flags.risks === undefined ? ['read'] : splitList(flags.risks),
      ...(flags.tools === undefined || flags.tools.length === 0 ? {} : { tools: flags.tools }),
      ...(flags.requests === undefined || flags.requests.length === 0 ? {} : { requests: flags.requests }),
      maxAutonomy: autonomy,
      days: Number(daysText),
    }, keys.issuer());
    store.install(passport);
    if (flags.out !== undefined) fs.writeFileSync(flags.out, JSON.stringify(passport, null, 2) + NL, { mode: 0o600 });
  } catch (err) {
    console.error(chalk.red('✗ ' + (err as Error).message));
    return 1;
  }
  audit(stateDir(config), { type: 'agent_identity', actor: 'owner', agent, target: passport.id, outcome: 'success', detail: { step: 'passport_issued', risks: passport.risks, autonomy: passport.max_autonomy, expiresAt: passport.expires_at } });
  console.log(chalk.green('✓ Passport ' + passport.id + ' issued for ' + agent));
  console.log('  Risks:    ' + passport.risks.join(', '));
  console.log('  Autonomy: ' + passport.max_autonomy);
  if (passport.tools !== undefined) console.log('  Tools:    ' + passport.tools.join(', '));
  if (passport.requests !== undefined) console.log('  Requests: ' + passport.requests.join('  '));
  console.log('  Expires:  ' + passport.expires_at);
  if (flags.out !== undefined) console.log(chalk.gray('  Copy written to ' + flags.out + ' (portable: another server verifies it against its trusted issuers).'));
  console.log(chalk.gray('  It can only restrict: the policy, the HITL gate and the tool gate all still apply.'));
  return 0;
}

export function passportShow(agentRaw: string, options: IdentityCommandOptions = {}): number {
  const agent = resolveAgent(agentRaw);
  if (agent === undefined) {
    console.error(chalk.red('✗ Not an agent: ' + agentRaw));
    return 1;
  }
  const config = configFrom(options);
  if (config === undefined) return 1;
  const keys = new AgentKeyStore(config.workspace_root);
  const state = new PassportStore(config.workspace_root, () => trusted(config, keys)).state(agent);
  if (state.status === 'none') {
    console.log(chalk.gray(agent + ' has no passport: the policy and the gates alone decide what it may do.'));
    return 0;
  }
  const colour = state.status === 'valid' ? chalk.green : chalk.red;
  console.log(colour(agent + ': ' + state.status) + (state.status === 'valid' ? '' : chalk.red(' (' + state.reason + '; the agent is read-only)')));
  if (state.passport !== undefined) console.log(JSON.stringify({ ...state.passport, signature: state.passport.signature.slice(0, 12) + '...' }, null, 2));
  return 0;
}

export function passportVerify(target: string, options: IdentityCommandOptions = {}): number {
  const config = configFrom(options);
  if (config === undefined) return 1;
  const keys = new AgentKeyStore(config.workspace_root);
  const agent = resolveAgent(target);
  if (agent !== undefined && !fs.existsSync(target)) {
    const state = new PassportStore(config.workspace_root, () => trusted(config, keys)).state(agent);
    if (state.status === 'valid') {
      console.log(chalk.green('✓ ' + agent + ': passport ' + state.passport.id + ' is valid until ' + state.passport.expires_at));
      return 0;
    }
    console.log(chalk.red('✗ ' + agent + ': ' + (state.status === 'none' ? 'no passport' : state.reason)));
    return 1;
  }
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (err) {
    console.error(chalk.red('✗ Could not read ' + target + ': ' + (err as Error).message));
    return 1;
  }
  const checked = verifyPassport(value, trusted(config, keys));
  if (!checked.ok) {
    console.log(chalk.red('✗ Not valid here: ' + checked.reason));
    return 1;
  }
  const expired = Date.parse(checked.passport.expires_at) <= Date.now();
  console.log((expired ? chalk.yellow('! Genuine but expired: ') : chalk.green('✓ Genuine: ')) + checked.passport.id + ' for ' + checked.passport.agent);
  return expired ? 1 : 0;
}

export function passportImport(file: string, options: IdentityCommandOptions = {}): number {
  const config = configFrom(options);
  if (config === undefined) return 1;
  const keys = new AgentKeyStore(config.workspace_root);
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    const checked = verifyPassport(value, trusted(config, keys));
    if (!checked.ok) throw new Error('the passport is ' + checked.reason);
    new PassportStore(config.workspace_root, () => trusted(config, keys)).install(checked.passport);
    audit(stateDir(config), { type: 'agent_identity', actor: 'owner', agent: checked.passport.agent, target: checked.passport.id, outcome: 'success', detail: { step: 'passport_imported' } });
    console.log(chalk.green('✓ Passport ' + checked.passport.id + ' now applies to ' + checked.passport.agent + ' on this server.'));
    return 0;
  } catch (err) {
    console.error(chalk.red('✗ Not imported: ' + (err as Error).message));
    return 1;
  }
}

export function passportRevoke(target: string, options: IdentityCommandOptions = {}): number {
  const config = configFrom(options);
  if (config === undefined) return 1;
  const keys = new AgentKeyStore(config.workspace_root);
  const store = new PassportStore(config.workspace_root, () => trusted(config, keys));
  const agent = resolveAgent(target);
  const revoked = store.revoke(agent ?? target.trim());
  if (revoked === undefined) {
    console.error(chalk.red('✗ No passport for ' + target));
    return 1;
  }
  audit(stateDir(config), { type: 'agent_identity', actor: 'owner', ...(agent === undefined ? {} : { agent }), target: revoked, outcome: 'success', detail: { step: 'passport_revoked' } });
  console.log(chalk.green('✓ Revoked passport ' + revoked + '.') + ' ' + chalk.yellow((agent ?? 'Its agent') + ' is read-only until a new passport is issued.'));
  return 0;
}

// ---------------------------------------------------------------------------
// vigyl nhi
// ---------------------------------------------------------------------------

export function nhiList(flags: { json?: boolean }, options: IdentityCommandOptions = {}): number {
  const config = configFrom(options);
  if (config === undefined) return 1;
  const keys = new AgentKeyStore(config.workspace_root);
  let items;
  try {
    items = buildInventory({
      now: new Date(),
      apiKeys: new ApiKeyStore(config.workspace_root).list(),
      ...(keys.issuerIdentity() === undefined ? {} : { issuer: keys.issuerIdentity() }),
      agents: keys.list(customNames(config)),
      passports: new PassportStore(config.workspace_root, () => trusted(config, keys)).list(),
      devices: listDevices(config.workspace_root).map((device) => ({ deviceId: device.deviceId, ...(device.label === undefined ? {} : { label: device.label }) })),
      // Names only: Object.keys never carries a value.
      servers: (config.mcp_servers ?? []).map((server) => ({ name: server.name, envNames: Object.keys(server.env ?? {}), plugin: server.plugin === true })),
      totp: new TotpStore(config.workspace_root).list(),
      audit: new AuditLog({ stateDir: stateDir(config) }).entries(),
    });
  } catch (err) {
    console.error(chalk.red('✗ ' + (err as Error).message));
    return 1;
  }
  // The backstop: the values of every configured server env must never appear.
  const values = (config.mcp_servers ?? []).flatMap((server) => Object.values(server.env ?? {}));
  if (flags.json === true) {
    console.log(JSON.stringify(items, null, 2));
    return 0;
  }
  console.log(chalk.white('Non-human identities: ' + items.length) + chalk.gray(' (ids and dates only; no secret is ever shown)'));
  console.log('');
  process.stdout.write(formatInventory(items, values));
  return 0;
}

function askOnTerminal(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return Promise.resolve(false);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'yes');
    });
  });
}

/**
 * Revoke an API key from the inventory. A write, so it is approved first: the
 * person types yes (or passes --yes); with no terminal and no --yes it is refused.
 */
export async function nhiRevoke(id: string, flags: { yes?: boolean }, options: IdentityCommandOptions = {}): Promise<number> {
  const clean = id.trim();
  if (!isApiKeyId(clean)) {
    console.error(chalk.red('✗ vigyl nhi revoke takes an API key id (key_...). Devices: vigyl device revoke; passports: vigyl passport revoke.'));
    return 1;
  }
  const config = configFrom(options);
  if (config === undefined) return 1;
  const store = new ApiKeyStore(config.workspace_root);
  const key = store.list().find((candidate) => candidate.id === clean);
  if (key === undefined) {
    console.error(chalk.red('✗ No API key with id ' + clean));
    return 1;
  }
  const approved = flags.yes === true || (await (options.confirm ?? askOnTerminal)('Revoke API key ' + key.id + ' ("' + key.name + '")? Requests with it, and every token from it, stop working. Type yes: '));
  if (!approved) {
    audit(stateDir(config), { type: 'agent_identity', actor: 'owner', target: clean, outcome: 'denied', detail: { step: 'nhi_revoke_declined' } });
    console.error(chalk.yellow('Not revoked (approve by typing yes, or pass --yes).'));
    return 1;
  }
  if (!store.revoke(clean)) {
    console.error(chalk.red('✗ No API key with id ' + clean));
    return 1;
  }
  audit(stateDir(config), { type: 'agent_identity', actor: 'owner', target: clean, outcome: 'success', detail: { step: 'nhi_revoked', kind: 'api_key' } });
  console.log(chalk.green('✓ Revoked ' + clean + '. It and every short-lived token minted from it get 401 from now on.'));
  return 0;
}

// ---------------------------------------------------------------------------
// vigyl device totp ...
// ---------------------------------------------------------------------------

export function deviceTotpEnroll(deviceId: string, options: IdentityCommandOptions = {}): number {
  const config = configFrom(options);
  if (config === undefined) return 1;
  const known = listDevices(config.workspace_root).some((device) => device.deviceId === deviceId);
  if (!known) {
    console.error(chalk.red('✗ No paired device ' + deviceId + ' (see vigyl device list)'));
    return 1;
  }
  let enrolled;
  try {
    enrolled = new TotpStore(config.workspace_root).enroll(deviceId);
  } catch (err) {
    console.error(chalk.red('✗ ' + (err as Error).message));
    return 1;
  }
  audit(stateDir(config), { type: 'agent_identity', actor: 'owner', target: deviceId, outcome: 'success', detail: { step: 'totp_enrolled' } });
  console.log(chalk.green('✓ TOTP enrolled for ' + deviceId));
  console.log('  Secret: ' + chalk.white(enrolled.secret));
  console.log('  URI:    ' + chalk.white(enrolled.uri));
  console.log(chalk.yellow('  Add it to an authenticator app now: it is not shown again.'));
  console.log(chalk.gray('  Step-up approvals from this device then need its current 6-digit code (docs/STEP-UP.md).'));
  return 0;
}

export function deviceTotpRemove(deviceId: string, options: IdentityCommandOptions = {}): number {
  const config = configFrom(options);
  if (config === undefined) return 1;
  if (!new TotpStore(config.workspace_root).remove(deviceId)) {
    console.error(chalk.red('✗ ' + deviceId + ' has no TOTP enrolment'));
    return 1;
  }
  audit(stateDir(config), { type: 'agent_identity', actor: 'owner', target: deviceId, outcome: 'success', detail: { step: 'totp_removed' } });
  console.log(chalk.green('✓ Removed the TOTP secret of ' + deviceId + '.'));
  return 0;
}

export function deviceTotpList(options: IdentityCommandOptions = {}): number {
  const config = configFrom(options);
  if (config === undefined) return 1;
  const devices = new TotpStore(config.workspace_root).list();
  if (devices.length === 0) {
    console.log(chalk.gray('No device has a TOTP secret. Enrol one: vigyl device totp enroll <deviceId>'));
    return 0;
  }
  for (const device of devices) console.log('  ' + chalk.white(device.deviceId) + chalk.gray('  since ' + device.createdAt + '  last used ' + (device.lastUsedAt ?? 'never')));
  return 0;
}
