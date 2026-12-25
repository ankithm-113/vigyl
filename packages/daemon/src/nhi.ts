/**
 * The non-human identity inventory (part 3, feature 140): `vigyl nhi`.
 *
 * One list of every credential Vigyl and its agents hold: REST API keys, the
 * short-lived token issuer, MCP and plugin credential environment names
 * (OAuth client credentials among them), paired device secrets, TOTP
 * enrolments, agent keys and passports. For each: when it was made, when it
 * was last used (the audit log, plus api-key-usage.json for keys), and a risk
 * from its scopes and age. It nudges: unused for 30 days or more, suggest
 * revoking; older than 90 days, suggest rotating.
 *
 * NEVER A SECRET. This module is handed ids, names and dates only: the
 * caller passes environment variable NAMES (Object.keys), device ids from
 * listDevices (which drops the secret), key summaries without hashes. Even
 * so, every string it prints goes through a final check against the values
 * the caller says must never appear (`mustNotContain`), as a backstop.
 */
import type { ApiKeySummary } from './api-keys';
import type { AgentIdentity } from './agent-identity';
import type { AuditEntry } from './audit-log';
import type { PassportState } from './passports';
import type { TotpDeviceSummary } from './totp';

export const UNUSED_DAYS = 30;
export const ROTATE_DAYS = 90;
const DAY_MS = 86_400_000;

export const NHI_KINDS = ['api_key', 'token_issuer', 'oauth_credential', 'credential_env', 'device_secret', 'totp_secret', 'agent_key', 'passport'] as const;
export type NhiKind = (typeof NHI_KINDS)[number];
export type NhiRisk = 'low' | 'medium' | 'high';

export interface NhiItem {
  kind: NhiKind;
  /** An id or a name: never a value. */
  id: string;
  label?: string;
  createdAt: string | null;
  lastUsedAt: string | null;
  risk: NhiRisk;
  riskReasons: string[];
  nudges: string[];
  /** How to revoke it, when Vigyl can. */
  revoke?: string;
}

export interface NhiSources {
  now: Date;
  apiKeys: readonly ApiKeySummary[];
  issuer?: AgentIdentity;
  agents: readonly AgentIdentity[];
  passports: ReadonlyArray<{ agent: string; state: PassportState }>;
  devices: ReadonlyArray<{ deviceId: string; label?: string }>;
  /** Each server's environment variable NAMES only. */
  servers: ReadonlyArray<{ name: string; envNames: readonly string[]; plugin: boolean }>;
  totp: readonly TotpDeviceSummary[];
  audit: readonly AuditEntry[];
}

const OAUTH_NAME = new RegExp('(?:CLIENT_SECRET|CLIENT_ID|TENANT_ID|REFRESH_TOKEN|SERVICE_ACCOUNT|OAUTH)', 'i');
const CREDENTIAL_NAME = new RegExp('(?:KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH|DSN|URL|CERT)', 'i');

function latest(...values: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const value of values) {
    if (value === null || value === undefined || Number.isNaN(Date.parse(value))) continue;
    if (best === null || Date.parse(value) > Date.parse(best)) best = value;
  }
  return best;
}

function days(from: string | null, now: Date): number | undefined {
  if (from === null) return undefined;
  const at = Date.parse(from);
  return Number.isNaN(at) ? undefined : Math.floor((now.getTime() - at) / DAY_MS);
}

/** The two nudges, from when it was made and when it was last used. */
export function nudgesFor(createdAt: string | null, lastUsedAt: string | null, now: Date, revocable: boolean): string[] {
  const out: string[] = [];
  const idle = days(lastUsedAt ?? createdAt, now);
  if (idle !== undefined && idle >= UNUSED_DAYS) {
    out.push((lastUsedAt === null ? 'never used, made ' + idle + ' days ago' : 'unused for ' + idle + ' days') + (revocable ? ': consider revoking it' : ': consider removing it'));
  }
  const age = days(createdAt, now);
  if (age !== undefined && age > ROTATE_DAYS) out.push(age + ' days old: rotate it');
  return out;
}

function raise(risk: NhiRisk): NhiRisk {
  return risk === 'low' ? 'medium' : 'high';
}

/** Build the inventory. Pure: everything it reads is in `sources`. */
export function buildInventory(sources: NhiSources): NhiItem[] {
  const { now, audit } = sources;
  const lastBy = (match: (entry: AuditEntry) => boolean): string | null => {
    let found: string | null = null;
    for (const entry of audit) if (match(entry)) found = latest(found, entry.at);
    return found;
  };
  const items: NhiItem[] = [];

  for (const key of sources.apiKeys) {
    const lastUsedAt = latest(key.lastUsedAt, lastBy((entry) => entry.actor === 'api:' + key.id));
    const reasons: string[] = [];
    let risk: NhiRisk = 'low';
    if (key.scopes.includes('commands:run')) {
      risk = 'high';
      reasons.push('can run commands (commands:run)');
    } else reasons.push('read scopes only: ' + key.scopes.join(', '));
    if (key.expiresAt === null) {
      risk = raise(risk);
      reasons.push('never expires');
    }
    if (key.expired) reasons.push('expired');
    const age = days(key.createdAt, now);
    if (age !== undefined && age > ROTATE_DAYS && risk !== 'high') risk = raise(risk);
    items.push({
      kind: 'api_key',
      id: key.id,
      label: key.name,
      createdAt: key.createdAt,
      lastUsedAt,
      risk,
      riskReasons: reasons,
      nudges: nudgesFor(key.createdAt, lastUsedAt, now, true),
      revoke: 'vigyl nhi revoke ' + key.id,
    });
  }

  if (sources.issuer !== undefined) {
    const lastUsedAt = lastBy((entry) => entry.type === 'agent_identity' && typeof entry.detail['step'] === 'string' && String(entry.detail['step']).startsWith('token_'));
    items.push({
      kind: 'token_issuer',
      id: sources.issuer.id + ' (' + sources.issuer.keyId + ')',
      label: 'signs short-lived tokens and passports',
      createdAt: sources.issuer.createdAt,
      lastUsedAt,
      risk: 'high',
      riskReasons: ['whoever holds this key can sign tokens and passports for this server'],
      // Not "unused, revoke it": the issuer is idle whenever nobody asks for tokens.
      nudges: nudgesFor(sources.issuer.createdAt, sources.issuer.createdAt, now, false).filter((line) => line.includes('rotate')),
    });
  }

  for (const server of sources.servers) {
    for (const name of server.envNames) {
      if (!CREDENTIAL_NAME.test(name) && !OAUTH_NAME.test(name)) continue;
      const oauth = OAUTH_NAME.test(name);
      items.push({
        kind: oauth ? 'oauth_credential' : 'credential_env',
        id: server.name + ':' + name,
        label: (server.plugin ? 'plugin ' : 'MCP server ') + server.name + ' reads ' + name + ' from the environment',
        createdAt: null,
        lastUsedAt: null,
        risk: server.plugin ? 'high' : 'medium',
        riskReasons: [server.plugin ? 'given to a third-party plugin' : 'given to a built-in MCP server', oauth ? 'an OAuth client credential (tokens are fetched with it and kept in memory only)' : 'a credential the server uses'],
        nudges: ['rotate it where it was issued; Vigyl cannot see its age'],
      });
    }
  }

  for (const device of sources.devices) {
    const createdAt = lastBy((entry) => entry.type === 'device_added' && entry.target === device.deviceId);
    const lastUsedAt = lastBy((entry) => entry.actor === device.deviceId);
    items.push({
      kind: 'device_secret',
      id: device.deviceId,
      ...(device.label === undefined ? {} : { label: device.label }),
      createdAt,
      lastUsedAt,
      risk: 'high',
      riskReasons: ['a paired device can run commands and approve them'],
      nudges: nudgesFor(createdAt, lastUsedAt, now, true),
      revoke: 'vigyl device revoke ' + device.deviceId,
    });
  }

  for (const device of sources.totp) {
    items.push({
      kind: 'totp_secret',
      id: device.deviceId,
      label: 'step-up TOTP secret',
      createdAt: device.createdAt,
      lastUsedAt: device.lastUsedAt,
      risk: 'medium',
      riskReasons: ['a second factor for step-up approvals on that device'],
      nudges: nudgesFor(device.createdAt, device.lastUsedAt, now, true),
      revoke: 'vigyl device totp remove ' + device.deviceId,
    });
  }

  for (const agent of sources.agents) {
    const lastUsedAt = lastBy((entry) => entry.agent === agent.id);
    items.push({
      kind: 'agent_key',
      id: agent.id,
      label: 'Ed25519 ' + agent.keyId,
      createdAt: agent.createdAt,
      lastUsedAt,
      risk: 'low',
      riskReasons: ["identifies the agent in audit entries and delegation tokens; it grants nothing by itself"],
      nudges: nudgesFor(agent.createdAt, agent.createdAt, now, false).filter((line) => line.includes('rotate')),
    });
  }

  for (const { agent, state } of sources.passports) {
    const passport = state.status === 'none' ? undefined : state.passport;
    const risks = passport?.risks ?? [];
    const lastUsedAt = lastBy((entry) => entry.agent === agent);
    items.push({
      kind: 'passport',
      id: passport?.id ?? agent,
      label: agent + ' (' + state.status + (passport === undefined ? '' : ', ' + passport.max_autonomy + ', ' + risks.join('/')) + ')',
      createdAt: passport?.issued_at ?? null,
      lastUsedAt,
      risk: risks.includes('destructive') ? 'high' : risks.includes('write') ? 'medium' : 'low',
      riskReasons: state.status === 'valid' ? ['expires ' + (passport?.expires_at ?? '?')] : [state.status === 'none' ? 'no passport' : state.reason + ': the agent is read-only'],
      nudges: state.status === 'valid' ? nudgesFor(passport?.issued_at ?? null, lastUsedAt, now, true) : [],
      ...(state.status === 'valid' ? { revoke: 'vigyl passport revoke ' + agent } : {}),
    });
  }

  return items;
}

/** Remove any of these values from the text (the backstop; nothing should match). */
export function scrubValues(text: string, mustNotContain: readonly string[]): string {
  let out = text;
  for (const value of [...mustNotContain].filter((v) => v.length >= 6).sort((a, b) => b.length - a.length)) {
    out = out.split(value).join('[REDACTED]');
  }
  return out;
}

/** A plain-text table for the CLI, one block per item. */
export function formatInventory(items: readonly NhiItem[], mustNotContain: readonly string[] = []): string {
  const NL = String.fromCharCode(10);
  if (items.length === 0) return 'No non-human identities found.' + NL;
  const lines: string[] = [];
  for (const kind of NHI_KINDS) {
    const group = items.filter((item) => item.kind === kind);
    if (group.length === 0) continue;
    lines.push(kind.replace('_', ' ').toUpperCase() + ' (' + group.length + ')');
    for (const item of group) {
      lines.push('  ' + item.id + (item.label === undefined ? '' : '  ' + item.label));
      lines.push('    risk ' + item.risk + ': ' + item.riskReasons.join('; '));
      lines.push('    created ' + (item.createdAt ?? 'unknown') + ', last used ' + (item.lastUsedAt ?? 'never (not in the audit log)'));
      for (const nudge of item.nudges) lines.push('    -> ' + nudge);
      if (item.revoke !== undefined && item.nudges.some((nudge) => nudge.includes('revok'))) lines.push('    revoke: ' + item.revoke);
    }
    lines.push('');
  }
  return scrubValues(lines.join(NL) + NL, mustNotContain);
}
