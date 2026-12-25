/**
 * Compliance evidence export (Month 15, feature 48).
 *
 * `vigyl compliance export --from <date> --to <date> [--out dir]` writes one
 * folder of evidence, and the same files as a .zip beside it (a minimal zip
 * writer below: node:zlib deflate plus a CRC-32, no dependency):
 *
 *   README.md                index, mapped to SOC 2 and ISO 27001 headings
 *   audit-log.jsonl          the audit entries in the range, as stored
 *   audit-chain.json         the whole chain's verification and the slice's
 *   approvals.jsonl          approvals, denials, policy decisions and grants
 *   access-review.json       devices, team members and roles, API keys by name
 *                            and scope (never a key or its hash)
 *   policies-and-grants.json policy.json as loaded, and the grants
 *   manifest.json            what was exported, when, and file sizes
 *
 * Every record goes through scrubForExport (audit-log.ts): the logger's
 * redaction, the audit log's own patterns and the exact secret values the
 * caller passes. This is evidence for an auditor, not a certification.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { AuditLog, audit, entryHash, scrubForExport, type AuditEntry, type AuditVerifyResult } from './audit-log';
import { ApiKeyStore } from './api-keys';
import { GrantStore } from './grants';
import { loadPolicy, policyPath } from './policy';
import { TeamManager } from './team';
import { listDevices } from './ws-server';

const NL = String.fromCharCode(10);

export const COMPLIANCE_FILES = [
  'README.md',
  'audit-log.jsonl',
  'audit-chain.json',
  'approvals.jsonl',
  'access-review.json',
  'policies-and-grants.json',
  'manifest.json',
] as const;

const APPROVAL_TYPES: ReadonlySet<string> = new Set(['approval_requested', 'approval_granted', 'approval_denied', 'policy_decision', 'grant']);

export interface ComplianceExportOptions {
  workspaceRoot: string;
  /** Inclusive range, epoch-safe Dates. */
  from: Date;
  to: Date;
  /** Where the evidence folder goes. Default <workspace>/.vigyl/compliance. */
  outDir?: string;
  /** Exact values that must never appear (the config's keys and tokens). */
  secrets?: readonly string[];
  /** Who ran the export, for the audit log. */
  actor?: string;
  /** Allow-listed Telegram chats and Slack users, from the config. */
  channels?: { telegramChatIds?: readonly (string | number)[]; slackUserIds?: readonly string[] };
  /** Write the .zip too. Default true. */
  zip?: boolean;
  now?: () => Date;
}

export interface ComplianceExportResult {
  folder: string;
  zip?: string;
  files: string[];
  counts: { auditEntries: number; approvals: number; devices: number; members: number; apiKeys: number; grants: number };
  chain: AuditVerifyResult;
  sliceLinked: boolean;
}

function day(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Do consecutive entries in the slice link up, and does each hash recompute? */
export function checkSlice(entries: readonly AuditEntry[]): { linked: boolean; firstProblem?: string } {
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i] as AuditEntry;
    const { hash, ...body } = entry;
    if (entryHash(body) !== hash) return { linked: false, firstProblem: 'entry ' + entry.seq + ' does not match its hash' };
    const previous = entries[i - 1];
    if (previous !== undefined && previous.seq + 1 === entry.seq && entry.prev !== previous.hash) {
      return { linked: false, firstProblem: 'entry ' + entry.seq + ' does not link to entry ' + previous.seq };
    }
  }
  return { linked: true };
}

function readme(options: ComplianceExportOptions, result: Omit<ComplianceExportResult, 'folder' | 'files'>, generatedAt: Date): string {
  const lines = [
    '# Vigyl compliance evidence',
    '',
    'Range: ' + options.from.toISOString() + ' to ' + options.to.toISOString() + '. Generated ' + generatedAt.toISOString() + '.',
    '',
    "This folder is evidence collected from one Vigyl daemon's own records. It is not a certification, an audit opinion or",
    'proof of compliance with SOC 2 or ISO 27001. The headings below say which controls each file can support; an auditor',
    'decides whether it is enough. Secrets are redacted on export; device secrets and API keys are never included.',
    '',
    '## Files',
    '',
    '| File | What it holds |',
    '|---|---|',
    '| audit-log.jsonl | ' + result.counts.auditEntries + ' audit entries in the range, one JSON object per line, with seq, prev and hash |',
    '| audit-chain.json | the hash chain check over the whole log (' + (result.chain.ok ? 'intact' : 'BROKEN') + ') and over this slice (' + (result.sliceLinked ? 'links' : 'does NOT link') + ') |',
    '| approvals.jsonl | ' + result.counts.approvals + ' approval requests, approvals, denials, policy decisions and grant events: who, what, when |',
    '| access-review.json | ' + result.counts.devices + ' paired devices, ' + result.counts.members + ' team members and roles, ' + result.counts.apiKeys + ' API keys by name and scope, allow-listed chats |',
    '| policies-and-grants.json | policy.json as loaded (or why it is invalid) and ' + result.counts.grants + ' just-in-time grants |',
    '| manifest.json | file names and sizes |',
    '',
    '## Mapping',
    '',
    '| Framework heading | Evidence here |',
    '|---|---|',
    '| SOC 2 CC6.1 logical access controls | access-review.json (devices, roles, API key scopes); policies-and-grants.json |',
    '| SOC 2 CC6.2 / CC6.3 granting and removing access | audit-log.jsonl device_added, device_revoked, team_member_added, team_member_removed; grant events in approvals.jsonl |',
    '| SOC 2 CC7.2 monitoring for anomalies and events | audit-log.jsonl; audit-chain.json (tamper evidence) |',
    '| SOC 2 CC7.3 / CC7.4 evaluating and responding to events | approvals.jsonl; command_run and ci_heal entries in audit-log.jsonl |',
    '| SOC 2 CC8.1 change management | approvals.jsonl (every change that needed a yes, and who gave it); policies-and-grants.json |',
    '| ISO 27001 A.5.15 access control, A.5.18 access rights | access-review.json; policies-and-grants.json |',
    '| ISO 27001 A.5.24 to A.5.28 incident management | approvals.jsonl; audit-log.jsonl |',
    '| ISO 27001 A.8.2 privileged access, A.8.5 secure authentication | access-review.json; grant events (time-boxed elevation, approved by someone else) |',
    '| ISO 27001 A.8.15 logging, A.8.16 monitoring | audit-log.jsonl; audit-chain.json |',
    '| ISO 27001 A.8.32 change management | approvals.jsonl; policies-and-grants.json |',
    '',
    '## Checking it',
    '',
    'The hashes refer to the entries as stored in .vigyl/audit. Run `vigyl audit verify` on the machine to check the live',
    'log; audit-chain.json records what that check said when this export was made.',
    '',
  ];
  return lines.join(NL);
}

/** Write the evidence folder (and zip). Throws on an I/O failure. */
export function exportCompliance(options: ComplianceExportOptions): ComplianceExportResult {
  if (!(options.from.getTime() <= options.to.getTime())) throw new Error('--from must be on or before --to.');
  const now = (options.now ?? (() => new Date()))();
  const stateDir = path.join(options.workspaceRoot, '.vigyl');
  const secrets = options.secrets ?? [];
  const clean = <T>(value: T): unknown => scrubForExport(value, secrets);

  const log = new AuditLog({ stateDir });
  const chain = log.verify();
  const entries = log.list({ since: options.from.getTime(), until: options.to.getTime() });
  const slice = checkSlice(entries);
  const approvals = entries
    .filter((entry) => APPROVAL_TYPES.has(entry.type))
    .map((entry) => ({ when: entry.at, who: entry.actor, what: entry.target, type: entry.type, outcome: entry.outcome, detail: entry.detail }));

  const devices = listDevices(options.workspaceRoot);
  const members = new TeamManager({ stateDir, seatLimit: () => null }).members();
  const apiKeys = new ApiKeyStore(options.workspaceRoot).list().map((key) => ({
    id: key.id, name: key.name, scopes: key.scopes, createdAt: key.createdAt, expiresAt: key.expiresAt, lastUsedAt: key.lastUsedAt, expired: key.expired,
  }));
  const policyLoad = loadPolicy(options.workspaceRoot);
  let policyFile: unknown = null;
  try {
    policyFile = JSON.parse(fs.readFileSync(policyPath(options.workspaceRoot), 'utf8'));
  } catch {
    policyFile = null;
  }
  const grants = new GrantStore({ stateDir }).list().filter((grant) =>
    grant.status === 'active' || (Date.parse(grant.createdAt) <= options.to.getTime() && Date.parse(grant.revokedAt ?? grant.expiresAt) >= options.from.getTime()));

  const counts = { auditEntries: entries.length, approvals: approvals.length, devices: devices.length, members: members.length, apiKeys: apiKeys.length, grants: grants.length };
  const summary = { counts, chain, sliceLinked: slice.linked };

  const outDir = options.outDir ?? path.join(stateDir, 'compliance');
  const name = 'vigyl-evidence-' + day(options.from) + '-to-' + day(options.to) + '-' + now.toISOString().replace(new RegExp('[:.]', 'g'), '-');
  const folder = path.join(outDir, name);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });

  const contents: Record<(typeof COMPLIANCE_FILES)[number], string> = {
    'README.md': readme(options, summary, now),
    'audit-log.jsonl': entries.map((entry) => JSON.stringify(clean(entry))).join(NL) + (entries.length > 0 ? NL : ''),
    'audit-chain.json': JSON.stringify(clean({ wholeLog: chain, slice: { from: options.from.toISOString(), to: options.to.toISOString(), entries: entries.length, ...slice } }), null, 2),
    'approvals.jsonl': approvals.map((row) => JSON.stringify(clean(row))).join(NL) + (approvals.length > 0 ? NL : ''),
    'access-review.json': JSON.stringify(clean({
      generatedAt: now.toISOString(),
      devices,
      teamMembers: members,
      policyRoles: policyLoad.status === 'invalid' ? {} : policyLoad.policy.roles,
      apiKeys,
      telegramChatIds: (options.channels?.telegramChatIds ?? []).map(String),
      slackUserIds: options.channels?.slackUserIds ?? [],
    }), null, 2),
    'policies-and-grants.json': JSON.stringify(clean({
      policy: { status: policyLoad.status, ...(policyLoad.status === 'invalid' ? { errors: policyLoad.errors } : {}), file: policyFile },
      grants,
    }), null, 2),
    'manifest.json': '',
  };
  const manifest = {
    generatedAt: now.toISOString(),
    from: options.from.toISOString(),
    to: options.to.toISOString(),
    files: COMPLIANCE_FILES.filter((file) => file !== 'manifest.json').map((file) => ({ file, bytes: Buffer.byteLength(contents[file], 'utf8') })),
    counts,
  };
  contents['manifest.json'] = JSON.stringify(manifest, null, 2);

  const written: string[] = [];
  for (const file of COMPLIANCE_FILES) {
    const target = path.join(folder, file);
    fs.writeFileSync(target, contents[file], { mode: 0o600 });
    written.push(target);
  }

  let zip: string | undefined;
  if (options.zip !== false) {
    zip = folder + '.zip';
    writeZip(zip, COMPLIANCE_FILES.map((file) => ({ name: name + '/' + file, data: Buffer.from(contents[file], 'utf8') })), now);
  }

  audit(stateDir, {
    type: 'compliance_export',
    actor: options.actor ?? 'owner',
    target: name,
    outcome: 'success',
    detail: { from: options.from.toISOString(), to: options.to.toISOString(), entries: entries.length, chainOk: chain.ok },
  });
  return { folder, ...(zip === undefined ? {} : { zip }), files: written, ...summary };
}

// ---------------------------------------------------------------------------
// A minimal zip writer: deflate (method 8), UTF-8 names, no zip64.
// ---------------------------------------------------------------------------

const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = (CRC_TABLE[(c ^ byte) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(at: Date): { time: number; date: number } {
  const year = Math.max(1980, at.getFullYear());
  return {
    time: (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate(),
  };
}

/** Write a zip of these files. Each must be under 4 GB; there are at most 65535. */
export function writeZip(file: string, entries: ReadonlyArray<{ name: string; data: Buffer }>, at: Date = new Date()): void {
  if (entries.length > 0xffff) throw new Error('Too many files for a zip.');
  const { time, date } = dosTime(at);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const compressed = zlib.deflateRawSync(entry.data);
    if (entry.data.length > 0xfffffffe || compressed.length > 0xfffffffe) throw new Error('A file is too large for a zip without zip64.');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, compressed);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...locals, ...centrals, end]), { mode: 0o600 });
}
