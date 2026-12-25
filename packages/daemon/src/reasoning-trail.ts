/**
 * The reasoning trail (part 3 feature 191): for each action the audit log
 * records, what led to it.
 *
 * When an action entry (command_run, an approval, a guard or governance
 * decision, a runbook or workflow step, ...) is written inside a request,
 * the request's trail so far (agent-observe.ts currentTrail: the request and
 * the inputs the model saw, each model call with only its own description
 * and explanation fields, the tool calls with their arguments and the tail of
 * their results, and the commands) is written to
 * <workspace>/.vigyl/trails/<ref>.json (0600 in a 0700 folder), and the
 * audit entry carries detail.trailRef. The ref is random; it says nothing
 * about the content.
 *
 * Never hidden chain-of-thought: a provider's thinking blocks never reach a
 * parsed answer, and of the answer only the fields named in
 * REASONING_FIELDS are kept.
 *
 * Every string was scrubbed and masked as it was collected; it is scrubbed
 * again here with the audit log's export scrubber (the registered secrets and
 * every token pattern) and masked with the data mask switched on, whatever
 * data_mask.enabled says. Retention: governance.trail.retention_days, pruned
 * at start-up and once a day.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { currentTrail, type TrailBuffer } from './agent-observe';
import { scrubForExport, setAuditTrailHook, type AuditEventType, type AuditInput } from './audit-log';
import { DataMasker, activeDataMask } from './data-mask';
import { DEFAULT_GOVERNANCE, type TrailConfig } from './governance-config';
import { logger } from './logger';

export const TRAILS_DIRNAME = 'trails';
const DAY_MS = 24 * 60 * 60 * 1000;
const NL = String.fromCharCode(10);
const REF = new RegExp('^tr_[0-9a-f]{24}$');

/** The audit entries that are actions and get a trail. */
export const TRAIL_TYPES: ReadonlySet<AuditEventType> = new Set<AuditEventType>([
  'command_run',
  'approval_requested',
  'approval_granted',
  'approval_denied',
  'mcp_gateway_call',
  'autonomy',
  'guard_decision',
  'governance_decision',
  'policy_decision',
  'investigation_refused',
  'runbook_step',
  'workflow_step',
  'ci_heal',
  'undo',
  'second_opinion',
  'task_limit',
  'injection_suspected',
  'a2a_task',
  'delegation',
  'handoff',
]);

export interface ReasoningTrail {
  version: 1;
  ref: string;
  at: string;
  /** The audit entry this explains. */
  auditType: string;
  target: string;
  /** The trace record of the same request, when traces are on. */
  traceId: string;
  kind: string;
  request: string;
  owner?: string;
  inputs: TrailBuffer['inputs'];
  model: TrailBuffer['model'];
  tools: TrailBuffer['tools'];
  commands: TrailBuffer['commands'];
  truncated: boolean;
}

export function isTrailRef(value: unknown): value is string {
  return typeof value === 'string' && REF.test(value);
}

export function trailsDir(stateDir: string): string {
  return path.join(stateDir, TRAILS_DIRNAME);
}

/** Scrub (registered secrets, token shapes, secret-named keys) and mask (forced on) every string. */
export function cleanTrailValue(value: unknown): unknown {
  const masker = new DataMasker({ ...activeDataMask().config, enabled: true });
  const walk = (item: unknown, depth: number): unknown => {
    if (typeof item === 'string') return masker.mask(item);
    if (item === null || typeof item !== 'object' || depth > 8) return item;
    if (Array.isArray(item)) return item.map((nested) => walk(nested, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(item as Record<string, unknown>)) out[key] = walk(nested, depth + 1);
    return out;
  };
  return walk(scrubForExport(value), 0);
}

export interface TrailStoreOptions {
  stateDir: string;
  retentionDays?: number;
  now?: () => Date;
}

export class TrailStore {
  readonly dir: string;
  readonly retentionDays: number;
  private readonly now: () => Date;

  constructor(options: TrailStoreOptions) {
    this.dir = trailsDir(options.stateDir);
    this.retentionDays = options.retentionDays ?? DEFAULT_GOVERNANCE.trail.retention_days;
    this.now = options.now ?? (() => new Date());
  }

  /** Write one trail; returns its ref. Throws on an I/O failure. */
  save(trail: TrailBuffer & { traceId: string }, entry: Pick<AuditInput, 'type' | 'target'>): string {
    const ref = 'tr_' + randomBytes(12).toString('hex');
    const record = cleanTrailValue({
      version: 1,
      ref,
      at: this.now().toISOString(),
      auditType: entry.type,
      target: entry.target ?? '',
      traceId: trail.traceId,
      kind: trail.kind,
      request: trail.request,
      ...(trail.owner === undefined ? {} : { owner: trail.owner }),
      inputs: trail.inputs,
      model: trail.model,
      tools: trail.tools,
      commands: trail.commands,
      truncated: trail.truncated,
    }) as ReasoningTrail;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, ref + '.json');
    const temporary = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(record, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, file);
    return ref;
  }

  load(ref: string): ReasoningTrail | undefined {
    if (!isTrailRef(ref)) return undefined;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, ref + '.json'), 'utf8')) as ReasoningTrail;
      return parsed !== null && typeof parsed === 'object' && parsed.version === 1 && parsed.ref === ref ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  /** Remove trails older than retention_days. Returns how many went. */
  prune(): number {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return 0;
    }
    const cutoff = this.now().getTime() - this.retentionDays * DAY_MS;
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue;
      const file = path.join(this.dir, name);
      try {
        if (fs.statSync(file).mtimeMs < cutoff) {
          fs.rmSync(file, { force: true });
          removed += 1;
        }
      } catch {
        // Try again on the next prune.
      }
    }
    return removed;
  }
}

let settings: TrailConfig = DEFAULT_GOVERNANCE.trail;

/** The audit hook: a trail for an action written inside a request. */
export function trailHook(stateDir: string, input: AuditInput): string | undefined {
  if (!settings.enabled || !TRAIL_TYPES.has(input.type)) return undefined;
  const trail = currentTrail();
  if (trail === undefined) return undefined;
  if (trail.inputs.length === 0 && trail.model.length === 0 && trail.tools.length === 0 && trail.commands.length === 0 && trail.request === '') return undefined;
  try {
    return new TrailStore({ stateDir, retentionDays: settings.retention_days }).save(trail, input);
  } catch (err) {
    logger.warn('Could not write a reasoning trail', { reason: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

/** Set by the daemon from governance.trail; off removes the hook. */
export function configureReasoningTrail(config: TrailConfig | undefined): void {
  settings = config ?? DEFAULT_GOVERNANCE.trail;
  setAuditTrailHook(settings.enabled ? trailHook : undefined);
}

export function trailSettings(): TrailConfig {
  return settings;
}

/**
 * Prune now and once a day. The timer is unref'd: nothing awaits it. Returns
 * the function that stops it.
 */
export function startTrailPruning(stateDir: string, now?: () => Date): () => void {
  const run = (): void => {
    try {
      const removed = new TrailStore({ stateDir, retentionDays: settings.retention_days, ...(now === undefined ? {} : { now }) }).prune();
      if (removed > 0) logger.info('Reasoning trails pruned', { removed });
    } catch (err) {
      logger.warn('Reasoning trail prune failed', { reason: err instanceof Error ? err.message : String(err) });
    }
  };
  run();
  const timer = setInterval(run, DAY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** For `vigyl audit show <seq> --trail`. */
export function formatTrail(trail: ReasoningTrail): string {
  const lines: string[] = [];
  lines.push('Reasoning trail ' + trail.ref + ' for ' + trail.auditType + ' (' + trail.target + '), ' + trail.at);
  lines.push('Request: ' + trail.request + (trail.owner === undefined ? '' : ' (from ' + trail.owner + ')'));
  lines.push('Trace: ' + trail.traceId + ' (vigyl why ' + trail.traceId + ', when traces are on)');
  if (trail.inputs.length > 0) {
    lines.push('', 'Inputs (data, as received; scrubbed and masked):');
    for (const input of trail.inputs) lines.push('  [' + input.source + '] ' + input.text.split(NL).join(NL + '    '));
  }
  if (trail.model.length > 0) {
    lines.push('', 'Model calls and the reasons they gave:');
    for (const call of trail.model) {
      lines.push('  ' + call.feature + ' by ' + call.agent + ' on ' + call.provider + ':' + call.model + (call.error === undefined ? '' : ' (failed: ' + call.error + ')'));
      for (const [key, text] of Object.entries(call.summary ?? {})) lines.push('    ' + key + ': ' + text);
    }
  }
  if (trail.tools.length > 0) {
    lines.push('', 'Tool calls:');
    for (const tool of trail.tools) lines.push('  ' + tool.name + ' (' + tool.risk + ', ' + tool.outcome + ') ' + JSON.stringify(tool.args) + (tool.result === '' ? '' : NL + '    ' + tool.result.slice(-300).split(NL).join(NL + '    ')));
  }
  if (trail.commands.length > 0) {
    lines.push('', 'Commands:');
    for (const run of trail.commands) lines.push('  $ ' + run.command + '  -> ' + run.status + ', exit ' + run.exitCode);
  }
  if (trail.truncated) lines.push('(Some items were left out to keep the trail small.)');
  return lines.join(NL);
}
