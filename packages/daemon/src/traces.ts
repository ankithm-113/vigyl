/**
 * "Why did it do that?" records (part 3 feature 142).
 *
 * One JSON file per request in <workspace>/.vigyl/traces/<id>.json (0600, in
 * a 0700 folder): what the model was given (the request and the inputs it
 * saw, as data), what it returned (the parsed fields), which tools and
 * commands ran and what came back (capped), the approvals and the outcome.
 * The id is the OpenTelemetry trace id, so the same id finds the spans in a
 * collector when telemetry export is on, and it travels on the result.
 *
 * Nothing secret is kept: every string passes the logger's scrub (runtime
 * secrets and token shapes) and then the data mask, and every output is
 * capped. Retention follows recordings: older than retention_days, or over
 * max_mb in total, and the oldest go first.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ClaimCheck } from './claims';
import { maskText } from './data-mask';
import { redactSecrets, scrubString } from './logger';
import { DEFAULT_TRACES_CONFIG, type TracesConfig } from './observability-config';
import { isTraceId } from './telemetry';

export const TRACES_DIRNAME = 'traces';
export const MAX_TEXT_CHARS = 4000;
export const MAX_OUTPUT_CHARS = 4000;
export const MAX_PARSED_CHARS = 8000;
export const MAX_TRACE_BYTES = 256 * 1024;
const MAX_ITEMS = 30;
const MAX_INPUTS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;

export type TraceKind = 'command' | 'approval' | 'self_heal' | 'other';

export interface TraceInput {
  /** Which call saw it: "parsed_command", "patch_proposal". */
  source: string;
  text: string;
}

export interface TraceModelCall {
  agent: string;
  feature: string;
  provider: string;
  model: string;
  variant?: string;
  durationMs: number;
  tokens: number;
  stopReason?: string;
  /** The answer as the schema parsed it, scrubbed, masked and capped. */
  parsed?: unknown;
  error?: string;
}

export interface TraceToolCall {
  name: string;
  risk: string;
  outcome: 'ok' | 'error';
  durationMs: number;
  result: string;
}

export interface TraceCommand {
  command: string;
  exitCode: number;
  status: 'completed' | 'failed' | 'timed_out' | 'refused';
  durationMs: number;
  /** The tail of the output. */
  output: string;
  approvalWaitMs?: number;
}

export interface TraceApproval {
  /** refused: an approve() the approval store did not accept (another owner, expired, busy). */
  event: 'requested' | 'approved' | 'denied' | 'refused';
  at: string;
  /** A one-way ref to the approval (as in the audit log), never the id itself. */
  approvalId?: string;
  reasons?: string[];
  waitMs?: number;
}

export interface TraceRecord {
  version: 1;
  id: string;
  kind: TraceKind;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  owner?: string;
  request: string;
  saw: TraceInput[];
  model: TraceModelCall[];
  tools: TraceToolCall[];
  commands: TraceCommand[];
  approvals: TraceApproval[];
  claims: ClaimCheck[];
  outcome?: { status: string; summary: string };
  truncated: boolean;
}

/** Scrubbed, masked and capped. Scrub before cutting, so a cut cannot expose half a secret. */
export function cleanText(text: string, max = MAX_TEXT_CHARS): string {
  const head = text.length > max * 2 ? text.slice(0, max * 2) : text;
  const clean = maskText(scrubString(head));
  return clean.length > max ? clean.slice(0, max) + ' [' + (text.length - max) + ' more characters not kept]' : clean;
}

/** The end of an output: where errors and summaries are. */
export function cleanTail(text: string, max = MAX_OUTPUT_CHARS): string {
  const tail = text.length > max * 2 ? text.slice(-max * 2) : text;
  const clean = maskText(scrubString(tail));
  return clean.length > max ? '[' + (text.length - max) + ' earlier characters not kept] ' + clean.slice(-max) : clean;
}

function maskDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return cleanText(value, 2000);
  if (value === null || typeof value !== 'object' || depth > 6) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => maskDeep(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) out[key] = maskDeep(nested, depth + 1);
  return out;
}

/** A model's parsed answer for the record: secret-named keys redacted, strings masked, capped. */
export function cleanParsed(value: unknown): unknown {
  const cleaned = maskDeep(redactSecrets(value));
  const json = JSON.stringify(cleaned);
  if (json === undefined || json.length <= MAX_PARSED_CHARS) return cleaned;
  return { truncated: cleanText(json, MAX_PARSED_CHARS) };
}

export function newTraceRecord(id: string, kind: TraceKind, request: string, now: Date, owner?: string): TraceRecord {
  return {
    version: 1,
    id,
    kind,
    startedAt: now.toISOString(),
    ...(owner === undefined ? {} : { owner: cleanText(owner, 200) }),
    request: cleanText(request),
    saw: [],
    model: [],
    tools: [],
    commands: [],
    approvals: [],
    claims: [],
    truncated: false,
  };
}

/** Append, keeping each list bounded; a dropped item marks the record truncated. */
export function pushBounded<T>(record: TraceRecord, list: T[], item: T, max = MAX_ITEMS): void {
  if (list.length >= max) {
    record.truncated = true;
    return;
  }
  list.push(item);
}

export function addInput(record: TraceRecord, source: string, text: string): void {
  if (text.trim() === '') return;
  pushBounded(record, record.saw, { source, text: cleanText(text) }, MAX_INPUTS);
}

export interface TraceStoreOptions {
  stateDir: string;
  settings?: TracesConfig | undefined;
  now?: () => Date;
}

export class TraceStore {
  readonly dir: string;
  readonly settings: TracesConfig;
  private readonly now: () => Date;
  private writesSincePrune = 0;

  constructor(options: TraceStoreOptions) {
    this.dir = path.join(options.stateDir, TRACES_DIRNAME);
    this.settings = options.settings ?? DEFAULT_TRACES_CONFIG;
    this.now = options.now ?? (() => new Date());
  }

  get enabled(): boolean {
    return this.settings.enabled;
  }

  save(record: TraceRecord): void {
    if (!this.enabled || !isTraceId(record.id)) return;
    let json = JSON.stringify(record, null, 2);
    if (Buffer.byteLength(json) > MAX_TRACE_BYTES) {
      // Too big: keep the decisions and outcome, drop the bulky inputs and outputs.
      const slim: TraceRecord = {
        ...record,
        truncated: true,
        saw: record.saw.map((input) => ({ source: input.source, text: input.text.slice(0, 500) })),
        tools: record.tools.map((tool) => ({ ...tool, result: tool.result.slice(-500) })),
        commands: record.commands.map((run) => ({ ...run, output: run.output.slice(-500) })),
      };
      json = JSON.stringify(slim, null, 2);
    }
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, record.id + '.json');
    const temporary = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, json, { mode: 0o600 });
    fs.renameSync(temporary, file);
    this.writesSincePrune += 1;
    if (this.writesSincePrune >= 20) this.prune();
  }

  load(id: string): TraceRecord | undefined {
    if (!isTraceId(id)) return undefined;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, id + '.json'), 'utf8')) as TraceRecord;
      return parsed !== null && typeof parsed === 'object' && parsed.version === 1 && parsed.id === id ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  /** Newest first. */
  list(limit = 50): Array<{ id: string; kind: TraceKind; startedAt: string; request: string; outcome?: string }> {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((name) => name.endsWith('.json') && isTraceId(name.slice(0, -5)));
    } catch {
      return [];
    }
    const entries = names
      .map((name) => {
        try {
          return { name, mtime: fs.statSync(path.join(this.dir, name)).mtimeMs };
        } catch {
          return undefined;
        }
      })
      .filter((entry): entry is { name: string; mtime: number } => entry !== undefined)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit);
    const out: Array<{ id: string; kind: TraceKind; startedAt: string; request: string; outcome?: string }> = [];
    for (const entry of entries) {
      const record = this.load(entry.name.slice(0, -5));
      if (record === undefined) continue;
      out.push({ id: record.id, kind: record.kind, startedAt: record.startedAt, request: record.request.slice(0, 120), ...(record.outcome === undefined ? {} : { outcome: record.outcome.status }) });
    }
    return out;
  }

  /** Drop records past retention, then the oldest until the folder fits max_mb. */
  prune(): number {
    this.writesSincePrune = 0;
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((name) => name.endsWith('.json'));
    } catch {
      return 0;
    }
    const cutoff = this.now().getTime() - this.settings.retention_days * DAY_MS;
    const files = names
      .map((name) => {
        const file = path.join(this.dir, name);
        try {
          const stat = fs.statSync(file);
          return { file, mtime: stat.mtimeMs, size: stat.size };
        } catch {
          return undefined;
        }
      })
      .filter((entry): entry is { file: string; mtime: number; size: number } => entry !== undefined)
      .sort((a, b) => a.mtime - b.mtime);
    let removed = 0;
    let total = files.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of files) {
      if (entry.mtime >= cutoff && total <= this.settings.max_mb * MB) break;
      try {
        fs.rmSync(entry.file, { force: true });
        removed += 1;
        total -= entry.size;
      } catch {
        // Try again on the next prune.
      }
    }
    return removed;
  }
}

/** For `vigyl why <id>`. */
export function formatTrace(record: TraceRecord): string {
  const NL = String.fromCharCode(10);
  const lines: string[] = [];
  lines.push('Trace ' + record.id + ' (' + record.kind + '), ' + record.startedAt + (record.durationMs === undefined ? '' : ', ' + record.durationMs + ' ms'));
  lines.push('Request: ' + record.request);
  if (record.saw.length > 0) {
    lines.push('', 'What it saw (data, as received; scrubbed and masked):');
    for (const input of record.saw) lines.push('  [' + input.source + '] ' + input.text.split(NL).join(NL + '    '));
  }
  if (record.model.length > 0) {
    lines.push('', 'What the model returned:');
    for (const call of record.model) {
      lines.push('  ' + call.feature + ' by ' + call.agent + ' (' + call.provider + ':' + call.model + (call.variant === undefined ? '' : ', ' + call.variant) + ', ' + call.durationMs + ' ms, ' + call.tokens + ' tokens)' + (call.error === undefined ? '' : ' failed: ' + call.error));
      if (call.parsed !== undefined) lines.push('    ' + JSON.stringify(call.parsed));
    }
  }
  if (record.tools.length > 0) {
    lines.push('', 'Tools:');
    for (const tool of record.tools) lines.push('  ' + tool.name + ' (' + tool.risk + ', ' + tool.outcome + ', ' + tool.durationMs + ' ms): ' + tool.result.slice(0, 300));
  }
  if (record.commands.length > 0) {
    lines.push('', 'Commands:');
    for (const run of record.commands) {
      lines.push('  $ ' + run.command + '  -> ' + run.status + ', exit ' + run.exitCode + ', ' + run.durationMs + ' ms' + (run.approvalWaitMs === undefined ? '' : ', approved after ' + Math.round(run.approvalWaitMs / 1000) + ' s'));
      if (run.output.trim() !== '') lines.push('    ' + run.output.slice(-600).split(NL).join(NL + '    '));
    }
  }
  if (record.approvals.length > 0) {
    lines.push('', 'Approvals:');
    for (const approval of record.approvals) {
      lines.push('  ' + approval.event + ' at ' + approval.at + (approval.waitMs === undefined ? '' : ' (after ' + Math.round(approval.waitMs / 1000) + ' s)') + (approval.reasons === undefined ? '' : ': ' + approval.reasons.join('; ')));
    }
  }
  if (record.claims.length > 0) {
    lines.push('', 'Claims checked against the output:');
    for (const check of record.claims) lines.push('  ' + check.verdict + ': "' + check.claim + '"' + (check.source === undefined ? '' : ' (' + check.source + ')'));
  }
  if (record.outcome !== undefined) lines.push('', 'Outcome: ' + record.outcome.status + (record.outcome.summary === '' ? '' : ': ' + record.outcome.summary));
  if (record.truncated) lines.push('(Some items were left out to keep the record small.)');
  return lines.join(NL);
}
