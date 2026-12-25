/**
 * The entry points' shared glue for investigation (Month 13): turning
 * "/investigate <title or alert id> [--service x]" into an incident, wiring
 * the evidence sources, writing refusals to the audit log, and counting one
 * command against the free tier. The daemon (app, Telegram) and the CLI both
 * build their dependencies here, so the read-only wiring exists once.
 */
import * as path from 'node:path';
import type { AlertRecord } from './alerts';
import { audit, AuditLog } from './audit-log';
import { correlateChanges, DEFAULT_CHANGE_SOURCES, type ChangeSource } from './change-correlator';
import type { InvestigateConfig } from './config';
import { collectMetrics } from './health';
import {
  formatInvestigation,
  investigate,
  InvestigationError,
  type CheckCommandRunner,
  type IncidentInput,
  type InvestigateDeps,
  type InvestigationResult,
} from './investigate';
import type { LlmProvider } from './llm';
import { analyzeLogs, isValidServiceName, realAllowedPaths, type AnalysisBilling } from './log-analyzer';
import { ReadOnlyHub, type HubLike } from './read-only';

export type InvestigationOutcome =
  | { status: 'investigation'; result: InvestigationResult; text: string }
  | { status: 'refused'; code: 'disabled' | 'bad_incident' | 'model_failed' | 'limit_reached'; message: string };

export const INVESTIGATE_USAGE = 'Usage: /investigate <incident title or alert id> [--service <name>]';

/**
 * The incident an argument names: a recent alert by id (its title, text and
 * time), or a title that started now. "--service <name>" may appear anywhere.
 */
export function parseInvestigateArgument(
  argument: string,
  alerts: readonly AlertRecord[],
  now: number,
): IncidentInput {
  const words = argument.trim().split(' ').filter((word) => word !== '');
  let service: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? '';
    if (word === '--service') {
      service = words[i + 1];
      i += 1;
    } else rest.push(word);
  }
  if (service !== undefined && !isValidServiceName(service)) {
    throw new InvestigationError('bad_incident', 'The service must be a name: letters, digits, @ . _ and -.');
  }
  const text = rest.join(' ');
  if (text === '') throw new InvestigationError('bad_incident', INVESTIGATE_USAGE);
  const alert = alerts.find((candidate) => candidate.id === text);
  if (alert !== undefined) {
    const at = Date.parse(alert.at);
    return {
      title: alert.title,
      startedAt: Number.isFinite(at) ? at : now,
      ...(service ? { service } : {}),
      symptoms: alert.text === '' ? [] : [alert.text],
    };
  }
  return { title: text, startedAt: now, ...(service ? { service } : {}), symptoms: [] };
}

export interface InvestigateWiring {
  workspaceRoot: string;
  /** analyze.paths: extra roots tail_file and grep_count may read. */
  analyzePaths: readonly string[];
  settings: InvestigateConfig;
  llm: LlmProvider;
  mcp: HubLike;
  /** Who asked; recorded as the actor of each refusal. */
  actor: string;
  alerts?: () => readonly AlertRecord[];
  runCommand?: CheckCommandRunner;
  onProgress?: (message: string) => void;
  /** Part 3 feature 152: suspect files from the repo graph. */
  suspects?: InvestigateDeps['suspects'];
}

/** The workspace's .vigyl: where the audit log lives. */
function auditStateDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl');
}

/** Everything investigate() needs, read-only by construction. */
export function buildInvestigateDeps(wiring: InvestigateWiring): InvestigateDeps {
  const stateDir = auditStateDir(wiring.workspaceRoot);
  const hub = new ReadOnlyHub(wiring.mcp, (record) =>
    audit(stateDir, {
      type: 'investigation_refused',
      actor: wiring.actor,
      target: record.subject,
      outcome: 'denied',
      detail: { kind: record.kind, code: record.code, reason: record.reason },
    }),
  );
  const allowedPaths = realAllowedPaths([wiring.workspaceRoot, ...wiring.analyzePaths]);
  const sources: readonly ChangeSource[] =
    wiring.settings.change_sources.length > 0 ? wiring.settings.change_sources : DEFAULT_CHANGE_SOURCES;
  const auditLog = new AuditLog({ stateDir });
  return {
    llm: wiring.llm,
    hub,
    workspaceRoot: wiring.workspaceRoot,
    allowedPaths,
    settings: wiring.settings,
    ...(wiring.alerts ? { alerts: wiring.alerts } : {}),
    ...(wiring.runCommand ? { runCommand: wiring.runCommand } : {}),
    ...(wiring.onProgress ? { onProgress: wiring.onProgress } : {}),
    ...(wiring.suspects ? { suspects: wiring.suspects } : {}),
    health: () => collectMetrics(wiring.workspaceRoot),
    logAnalysis: async (incident) => {
      if (incident.service === undefined || !wiring.settings.analyze_logs) return undefined;
      const result = await analyzeLogs({ kind: 'service', name: incident.service }, { llm: wiring.llm, allowAnyPath: false, allowedPaths });
      return [result.summary, ...result.anomalies.map((a) => `[${a.severity}] ${a.description} | ${a.lines.join(' | ')}`)].join(String.fromCharCode(10));
    },
    correlate: (spikeAt, windowMin) =>
      correlateChanges(spikeAt, windowMin, { hub, sources, audit: auditLog, timeoutMs: wiring.settings.check_timeout_seconds * 1000 }),
  };
}

/**
 * Run one investigation, counted as one command. Over the free limit nothing
 * reaches the model; a model failure gives the command back.
 */
export async function runInvestigation(
  incident: IncidentInput,
  deps: InvestigateDeps,
  options: { enabled: boolean; billing?: AnalysisBilling },
): Promise<InvestigationOutcome> {
  if (!options.enabled) {
    return { status: 'refused', code: 'disabled', message: 'Investigation is turned off on this server (investigate.enabled).' };
  }
  const allowance = options.billing?.checkCommandAllowed();
  if (allowance !== undefined && !allowance.allowed) return { status: 'refused', code: 'limit_reached', message: allowance.message };
  options.billing?.recordCommand();
  try {
    const result = await investigate(incident, deps);
    return { status: 'investigation', result, text: formatInvestigation(result) };
  } catch (err) {
    // Nothing useful came back: give the command back.
    options.billing?.refundCommand?.();
    if (!(err instanceof InvestigationError)) throw err;
    return { status: 'refused', code: err.code === 'disabled' ? 'disabled' : err.code, message: err.message };
  }
}
