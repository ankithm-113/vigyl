/**
 * AI regulation evidence (part 3 feature 190): `vigyl governance export`.
 *
 * Built on the SOC 2 export (compliance-export.ts): the same audit slice,
 * the same scrubbing (scrubForExport) and the same zip writer. What it adds
 * is the AI side of the record:
 *
 *   actions    what the AI did: the action entries of the audit log in the
 *              range, with the agent, the outcome and the reasoning trail ref
 *   approvals  who approved each: requester, approver, channel and times,
 *              paired by the one-way approval ref
 *   models     which provider and model answered: from each action's
 *              reasoning trail and from the trace records in the range
 *   oversight  what oversight existed: approval rules, policy.json, autonomy
 *              levels, two-person and step-up rules, the guard and limits,
 *              governance (residency and approved models), as configured
 *              now, with the config_changed entries that show when keys moved
 *   incidents  incident entries, and AI actions that failed or were refused
 *   mapping    each item against the obligations in docs/AI-GOVERNANCE-STATUS.md
 *   chain      the hash chain over the whole log and over the slice
 *
 * The chain is verified first. A break throws GovernanceChainError and no
 * pack is written, unless allowBrokenChain is set; then the pack says BROKEN
 * on its first line and in chain.json, and the caller still exits non-zero.
 *
 * Records, not compliance: README.md says so first.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { channelOf } from './analytics';
import { AuditLog, audit, csvCell, scrubForExport, type AuditEntry, type AuditVerifyResult } from './audit-log';
import { checkSlice, writeZip } from './compliance-export';
import { governanceSnapshot } from './governance';
import { DEFAULT_GOVERNANCE, GovernanceConfigSchema } from './governance-config';
import { loadPolicy } from './policy';
import { TrailStore, isTrailRef } from './reasoning-trail';
import { TraceStore } from './traces';

const NL = String.fromCharCode(10);
const CRLF = String.fromCharCode(13) + String.fromCharCode(10);

export const GOVERNANCE_FORMATS = ['json', 'csv', 'zip'] as const;
export type GovernanceFormat = (typeof GOVERNANCE_FORMATS)[number];

/** Audit types that record something an agent did or was stopped from doing. */
export const AI_ACTION_TYPES: ReadonlySet<string> = new Set([
  'command_run',
  'mcp_gateway_call',
  'runbook_step',
  'workflow_run',
  'workflow_step',
  'schedule',
  'ci_heal',
  'autonomy',
  'undo',
  'durable_run',
  'a2a_task',
  'a2a_call',
  'delegation',
  'handoff',
  'second_opinion',
  'guard_decision',
  'governance_decision',
  'policy_decision',
  'investigation_refused',
  'task_limit',
  'injection_suspected',
]);

const APPROVAL_TYPES: ReadonlySet<string> = new Set(['approval_requested', 'approval_granted', 'approval_denied']);
const INCIDENT_TYPES: ReadonlySet<string> = new Set(['incident_opened', 'incident_status_changed', 'status_update_sent']);
/** Refusals and stops that count as an incident involving an AI action. */
const AI_STOP_TYPES: ReadonlySet<string> = new Set(['guard_decision', 'governance_decision', 'task_limit', 'injection_suspected', 'undo']);

export interface MappingRow {
  framework: string;
  reference: string;
  obligation: string;
  evidence: string;
  /** Whether docs/AI-GOVERNANCE-STATUS.md read the official text for this row. */
  verified: boolean;
  source: string;
}

/** Kept in step with docs/AI-GOVERNANCE-STATUS.md (checked 2026-12-25). */
export const OBLIGATION_MAPPING: readonly MappingRow[] = [
  { framework: 'EU AI Act', reference: 'Art. 12', obligation: 'automatic recording of events (logs) over the lifetime of a high-risk system', evidence: 'actions, models, chain', verified: true, source: 'https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-12' },
  { framework: 'EU AI Act', reference: 'Art. 26(6)', obligation: 'deployers keep the automatically generated logs under their control for at least six months', evidence: 'actions, chain (audit retention: audit.retention_days)', verified: true, source: 'https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-26' },
  { framework: 'EU AI Act', reference: 'Art. 14', obligation: 'high-risk systems can be effectively overseen by natural persons, who can override or stop them', evidence: 'approvals, oversight', verified: true, source: 'https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-14' },
  { framework: 'EU AI Act', reference: 'Art. 26(2)', obligation: 'deployers assign human oversight to competent, trained people with authority', evidence: 'approvals (who approved), oversight (two-person, step-up, roles)', verified: true, source: 'https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-26' },
  { framework: 'EU AI Act', reference: 'Art. 26(1)', obligation: 'use the system in accordance with its instructions for use', evidence: 'oversight (configuration in force)', verified: true, source: 'https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-26' },
  { framework: 'EU AI Act', reference: 'Art. 26(5)', obligation: 'monitor operation; report risks and serious incidents; suspend use', evidence: 'incidents, actions (refusals and stops)', verified: true, source: 'https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-26' },
  { framework: 'EU AI Act', reference: 'Art. 4', obligation: 'measures supporting AI literacy of staff', evidence: 'not covered: training records live elsewhere', verified: false, source: 'secondary source only' },
  { framework: 'EU AI Act', reference: 'Art. 113', obligation: 'dates: Annex III high-risk from 2 December 2027, Annex I from 2 August 2028 (as amended)', evidence: 'none (dates only)', verified: true, source: 'https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-113' },
  { framework: 'ISO/IEC 42001:2023', reference: 'Annex A.6', obligation: 'AI system life cycle', evidence: 'models, oversight (config_changed entries)', verified: false, source: 'structure only, standard text not read' },
  { framework: 'ISO/IEC 42001:2023', reference: 'Annex A.7', obligation: 'data for AI systems', evidence: 'oversight.governance (data classes, approved models, residency)', verified: false, source: 'structure only, standard text not read' },
  { framework: 'ISO/IEC 42001:2023', reference: 'Annex A.9', obligation: 'use of AI systems', evidence: 'actions, approvals, oversight (autonomy)', verified: false, source: 'structure only, standard text not read' },
  { framework: 'ISO/IEC 42001:2023', reference: 'Annex A.10', obligation: 'third-party and customer relationships', evidence: 'models (providers), oversight.governance.residency (endpoint and tool regions)', verified: false, source: 'structure only, standard text not read' },
];

export class GovernanceChainError extends Error {
  constructor(message: string, readonly chain: AuditVerifyResult, readonly slice: { linked: boolean; firstProblem?: string }) {
    super(message);
    this.name = 'GovernanceChainError';
  }
}

export interface GovernanceExportOptions {
  workspaceRoot: string;
  from: Date;
  to: Date;
  format?: GovernanceFormat;
  /** Default <workspace>/.vigyl/governance. */
  outDir?: string;
  secrets?: readonly string[];
  actor?: string;
  /** The config in force (hitl, autonomy, two_person, step_up, guard, limits, governance, models). */
  settings?: Record<string, unknown>;
  /** Write a pack marked BROKEN instead of refusing. The caller still reports failure. */
  allowBrokenChain?: boolean;
  now?: () => Date;
}

export interface ActionRow {
  seq: number;
  at: string;
  type: string;
  actor: string;
  agent: string;
  target: string;
  outcome: string;
  approvalRef: string;
  trailRef: string;
  models: string;
}

export interface ApprovalRow {
  approvalRef: string;
  target: string;
  requestedAt: string;
  requestedBy: string;
  agent: string;
  decision: 'granted' | 'denied' | 'refused' | 'pending';
  approver: string;
  channel: string;
  decidedAt: string;
  votes: string;
}

export interface ModelRow {
  provider: string;
  model: string;
  calls: number;
  features: string;
  sources: string;
}

export interface IncidentRow {
  seq: number;
  at: string;
  type: string;
  target: string;
  outcome: string;
  agent: string;
  why: string;
}

export interface GovernanceExportResult {
  folder: string;
  zip?: string;
  files: string[];
  counts: { actions: number; approvals: number; models: number; incidents: number; trails: number };
  chain: AuditVerifyResult;
  sliceLinked: boolean;
  broken: boolean;
}

function day(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}

function chainProblem(chain: AuditVerifyResult, slice: { linked: boolean; firstProblem?: string }): string {
  if (!chain.ok) {
    const b = chain.break;
    return 'the audit hash chain is BROKEN' + (b === undefined ? '' : ' at entry ' + b.seq + ' (' + b.file + ' line ' + b.line + '): ' + b.reason);
  }
  return 'the exported slice does not link: ' + (slice.firstProblem ?? 'unknown');
}

function toCsvRows<T extends object>(columns: readonly (keyof T & string)[], rows: readonly T[]): string {
  const out = [columns.join(',')];
  for (const row of rows) out.push(columns.map((column) => csvCell((row as Record<string, unknown>)[column])).join(','));
  return out.join(CRLF) + CRLF;
}

/** Pair approval requests with their decisions by the one-way ref. */
export function buildApprovals(entries: readonly AuditEntry[]): ApprovalRow[] {
  const rows = new Map<string, ApprovalRow>();
  const order: string[] = [];
  for (const entry of entries) {
    if (!APPROVAL_TYPES.has(entry.type)) continue;
    const ref = str(entry.detail['approvalRef']);
    const key = ref !== '' ? ref : 'seq:' + entry.seq;
    let row = rows.get(key);
    if (row === undefined) {
      row = { approvalRef: ref, target: entry.target, requestedAt: '', requestedBy: '', agent: entry.agent ?? '', decision: 'pending', approver: '', channel: '', decidedAt: '', votes: '' };
      rows.set(key, row);
      order.push(key);
    }
    if (entry.type === 'approval_requested') {
      row.requestedAt = entry.at;
      row.requestedBy = entry.actor;
      if (row.target === '') row.target = entry.target;
      if (row.agent === '' && entry.agent !== undefined) row.agent = entry.agent;
      continue;
    }
    row.approver = entry.actor;
    row.channel = channelOf(entry.actor);
    row.decidedAt = entry.at;
    row.decision = entry.type === 'approval_denied' ? 'denied' : entry.outcome === 'success' ? 'granted' : entry.outcome === 'denied' ? 'refused' : 'pending';
    const votes = entry.detail['votes'] ?? entry.detail['approvers'];
    if (votes !== undefined) row.votes = typeof votes === 'string' ? votes : JSON.stringify(votes);
    if (entry.agent !== undefined && row.agent === '') row.agent = entry.agent;
  }
  return order.map((key) => rows.get(key) as ApprovalRow);
}

/** Write the evidence pack. Throws GovernanceChainError on a broken chain (unless allowed) and on an I/O failure. */
export function exportGovernance(options: GovernanceExportOptions): GovernanceExportResult {
  if (!(options.from.getTime() <= options.to.getTime())) throw new Error('--from must be on or before --to.');
  const format = options.format ?? 'zip';
  if (!(GOVERNANCE_FORMATS as readonly string[]).includes(format)) throw new Error('--format must be json, csv or zip.');
  const now = (options.now ?? (() => new Date()))();
  const stateDir = path.join(options.workspaceRoot, '.vigyl');
  const secrets = options.secrets ?? [];
  const clean = (value: unknown): unknown => scrubForExport(value, secrets);

  // 1. The chain, before anything else is read or written.
  const log = new AuditLog({ stateDir });
  const chain = log.verify();
  const entries = log.list({ since: options.from.getTime(), until: options.to.getTime() });
  const slice = checkSlice(entries);
  const broken = !chain.ok || !slice.linked;
  if (broken && options.allowBrokenChain !== true) {
    throw new GovernanceChainError('Refusing to write AI governance evidence: ' + chainProblem(chain, slice) + '. Run vigyl audit verify; pass --allow-broken-chain to write a pack marked BROKEN.', chain, slice);
  }

  // 2. Actions, with the models from their trails.
  const trails = new TrailStore({ stateDir });
  const modelCounts = new Map<string, { provider: string; model: string; calls: number; features: Set<string>; sources: Set<string> }>();
  const countModel = (provider: string, model: string, feature: string, source: string): void => {
    const key = provider + ':' + model;
    let row = modelCounts.get(key);
    if (row === undefined) {
      row = { provider, model, calls: 0, features: new Set(), sources: new Set() };
      modelCounts.set(key, row);
    }
    row.calls += 1;
    row.features.add(feature);
    row.sources.add(source);
  };
  let trailCount = 0;
  const actions: ActionRow[] = [];
  const trailRecords: unknown[] = [];
  for (const entry of entries) {
    if (!AI_ACTION_TYPES.has(entry.type) && !APPROVAL_TYPES.has(entry.type)) continue;
    const trailRef = str(entry.detail['trailRef']);
    const trail = isTrailRef(trailRef) ? trails.load(trailRef) : undefined;
    const models: string[] = [];
    if (trail !== undefined) {
      trailCount += 1;
      trailRecords.push(trail);
      for (const call of trail.model) {
        countModel(call.provider, call.model, call.feature, 'trail');
        models.push(call.provider + ':' + call.model);
      }
    }
    if (!AI_ACTION_TYPES.has(entry.type)) continue;
    actions.push({
      seq: entry.seq,
      at: entry.at,
      type: entry.type,
      actor: entry.actor,
      agent: entry.agent ?? '',
      target: entry.target,
      outcome: entry.outcome,
      approvalRef: str(entry.detail['approvalRef']),
      trailRef,
      models: [...new Set(models)].join(' '),
    });
  }

  // 3. Trace records in the range add the calls that left no audit entry.
  const traces = new TraceStore({ stateDir });
  for (const summary of traces.list(5000)) {
    const at = Date.parse(summary.startedAt);
    if (!(at >= options.from.getTime() && at <= options.to.getTime())) continue;
    const record = traces.load(summary.id);
    for (const call of record?.model ?? []) countModel(call.provider, call.model, call.feature, 'trace');
  }
  const models: ModelRow[] = [...modelCounts.values()]
    .sort((a, b) => b.calls - a.calls)
    .map((row) => ({ provider: row.provider, model: row.model, calls: row.calls, features: [...row.features].sort().join(' '), sources: [...row.sources].sort().join(' ') }));

  // 4. Approvals and incidents.
  const approvals = buildApprovals(entries);
  const incidents: IncidentRow[] = entries
    .filter((entry) => INCIDENT_TYPES.has(entry.type) || AI_STOP_TYPES.has(entry.type) || (AI_ACTION_TYPES.has(entry.type) && entry.agent !== undefined && entry.outcome === 'failure'))
    .map((entry) => ({
      seq: entry.seq,
      at: entry.at,
      type: entry.type,
      target: entry.target,
      outcome: entry.outcome,
      agent: entry.agent ?? '',
      why: INCIDENT_TYPES.has(entry.type) ? 'incident' : AI_STOP_TYPES.has(entry.type) ? 'AI action stopped or refused' : 'AI action failed',
    }));

  // 5. Oversight in force.
  const settings = options.settings ?? {};
  const governanceParsed = GovernanceConfigSchema.safeParse(settings['governance'] ?? {});
  const policy = loadPolicy(options.workspaceRoot);
  const oversight = {
    note: 'Settings as configured when this pack was made. config_changed lists the keys that changed in the range, by name only; values are not kept in the audit log.',
    approvals: settings['hitl'] ?? null,
    policy: { status: policy.status, ...(policy.status === 'invalid' ? { errors: policy.errors } : { rules: policy.policy }) },
    autonomy: settings['autonomy'] ?? null,
    twoPerson: settings['two_person'] ?? null,
    stepUp: settings['step_up'] ?? null,
    guard: settings['guard'] ?? null,
    limits: settings['limits'] ?? null,
    governance: governanceSnapshot(governanceParsed.success ? governanceParsed.data : DEFAULT_GOVERNANCE),
    models: { provider: settings['provider'] ?? null, agents: (settings['llm'] as { agents?: unknown } | undefined)?.agents ?? null, routing: (settings['llm'] as { routing?: unknown } | undefined)?.routing ?? null },
    configChanged: entries.filter((entry) => entry.type === 'config_changed').map((entry) => ({ seq: entry.seq, at: entry.at, keys: entry.detail['keys'] ?? [] })),
  };

  const chainRecord = {
    status: broken ? 'BROKEN' : 'intact',
    wholeLog: chain,
    slice: { from: options.from.toISOString(), to: options.to.toISOString(), entries: entries.length, ...slice },
    ...(broken ? { problem: chainProblem(chain, slice) } : {}),
  };
  const counts = { actions: actions.length, approvals: approvals.length, models: models.length, incidents: incidents.length, trails: trailCount };

  // 6. Files.
  const outDir = options.outDir ?? path.join(stateDir, 'governance');
  const name = 'vigyl-ai-evidence-' + day(options.from) + '-to-' + day(options.to) + '-' + now.toISOString().replace(new RegExp('[:.]', 'g'), '-');
  const folder = path.join(outDir, name);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });

  const contents = new Map<string, string>();
  contents.set('README.md', readme(options, counts, broken, broken ? chainProblem(chain, slice) : '', now, format));
  const pack = {
    generatedAt: now.toISOString(),
    from: options.from.toISOString(),
    to: options.to.toISOString(),
    disclaimer: 'Records, not compliance and not legal advice. See README.md and docs/AI-GOVERNANCE-STATUS.md.',
    chain: chainRecord,
    actions,
    approvals,
    models,
    oversight,
    incidents,
    mapping: OBLIGATION_MAPPING,
  };
  if (format === 'json' || format === 'zip') {
    contents.set('governance-evidence.json', JSON.stringify(clean(pack), null, 2));
    contents.set('trails.jsonl', trailRecords.map((trail) => JSON.stringify(clean(trail))).join(NL) + (trailRecords.length > 0 ? NL : ''));
  }
  if (format === 'csv' || format === 'zip') {
    contents.set('actions.csv', toCsvRows<ActionRow>(['seq', 'at', 'type', 'actor', 'agent', 'target', 'outcome', 'approvalRef', 'trailRef', 'models'], clean(actions) as ActionRow[]));
    contents.set('approvals.csv', toCsvRows<ApprovalRow>(['approvalRef', 'target', 'requestedAt', 'requestedBy', 'agent', 'decision', 'approver', 'channel', 'decidedAt', 'votes'], clean(approvals) as ApprovalRow[]));
    contents.set('models.csv', toCsvRows<ModelRow>(['provider', 'model', 'calls', 'features', 'sources'], clean(models) as ModelRow[]));
    contents.set('incidents.csv', toCsvRows<IncidentRow>(['seq', 'at', 'type', 'target', 'outcome', 'agent', 'why'], clean(incidents) as IncidentRow[]));
    contents.set('mapping.csv', toCsvRows<MappingRow>(['framework', 'reference', 'obligation', 'evidence', 'verified', 'source'], OBLIGATION_MAPPING));
    contents.set('oversight.json', JSON.stringify(clean(oversight), null, 2));
    contents.set('chain.json', JSON.stringify(clean(chainRecord), null, 2));
  }
  const manifest = {
    generatedAt: now.toISOString(),
    format,
    chain: chainRecord.status,
    files: [...contents.entries()].map(([file, data]) => ({ file, bytes: Buffer.byteLength(data, 'utf8') })),
    counts,
  };
  contents.set('manifest.json', JSON.stringify(manifest, null, 2));

  const written: string[] = [];
  for (const [file, data] of contents) {
    const target = path.join(folder, file);
    fs.writeFileSync(target, data, { mode: 0o600 });
    written.push(target);
  }
  let zip: string | undefined;
  if (format === 'zip') {
    zip = folder + '.zip';
    writeZip(zip, [...contents.entries()].map(([file, data]) => ({ name: name + '/' + file, data: Buffer.from(data, 'utf8') })), now);
  }

  audit(stateDir, {
    type: 'compliance_export',
    actor: options.actor ?? 'owner',
    target: name,
    outcome: broken ? 'failure' : 'success',
    detail: { kind: 'ai_governance', format, from: options.from.toISOString(), to: options.to.toISOString(), actions: actions.length, chainOk: !broken },
  });
  return { folder, ...(zip === undefined ? {} : { zip }), files: written, counts, chain, sliceLinked: slice.linked, broken };
}

function readme(options: GovernanceExportOptions, counts: GovernanceExportResult['counts'], broken: boolean, problem: string, now: Date, format: GovernanceFormat): string {
  const lines = [
    ...(broken ? ['# BROKEN AUDIT CHAIN: ' + problem, '', 'Do not rely on this pack until the break is explained (vigyl audit verify).', ''] : []),
    '# Vigyl AI governance evidence',
    '',
    'Range: ' + options.from.toISOString() + ' to ' + options.to.toISOString() + '. Generated ' + now.toISOString() + '. Format: ' + format + '.',
    '',
    '**Records, not compliance, and not legal advice.** This pack is what one Vigyl daemon recorded about its own AI',
    'actions. Whether the EU AI Act or ISO/IEC 42001 applies to your use, and whether these records are enough, is for',
    'you, your counsel and your auditor. See docs/AI-GOVERNANCE-STATUS.md for what was checked against the official text',
    'and what was not.',
    '',
    '## Contents',
    '',
    '| Part | What it holds |',
    '|---|---|',
    '| actions | ' + counts.actions + ' actions the AI took or was stopped from taking (audit seq, agent, outcome, trail ref, models) |',
    '| approvals | ' + counts.approvals + ' approvals: requester, approver, channel, times, decision |',
    '| models | ' + counts.models + ' provider and model pairs that answered, from ' + counts.trails + ' reasoning trails and the trace records |',
    '| oversight | approval rules, policy, autonomy, two-person, step-up, guard, limits, residency and approved models |',
    '| incidents | ' + counts.incidents + ' incident entries and AI actions that failed or were refused |',
    '| mapping | each part against EU AI Act and ISO/IEC 42001 references; verified says whether the official text was read |',
    '| chain | the audit hash chain over the whole log and this slice: ' + (broken ? 'BROKEN' : 'intact') + ' |',
    '',
    'governance-evidence.json holds every part (json and zip); the csv files hold one part each (csv and zip);',
    'trails.jsonl holds the reasoning trails the actions refer to. Every record is scrubbed for secrets on export.',
    '',
  ];
  return lines.join(NL);
}
