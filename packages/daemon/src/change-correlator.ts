/**
 * Change correlation (Month 13, feature 21): what changed just before a spike.
 *
 * Sources, each optional:
 *   - deploy history from whichever list tools are configured
 *     (investigate.change_sources: vercel_deployments, railway_deployments,
 *     argocd_app_history, helm_history, ...), and GitHub recent_commits;
 *   - the audit log: config changes, approved deploys and scale actions.
 *
 * Every tool call goes through ReadOnlyHub, so a misconfigured source that
 * names a write tool is refused, not run. A source that is missing, refused,
 * failing or slow is skipped and reported, never an error: the correlation is
 * evidence, and partial evidence is still useful.
 *
 * Ranking: closer to the spike first, larger blast radius first, as one score
 * (0.6 x closeness + 0.4 x blast radius / 3). Each change cites its source:
 * the tool and the id it gave, or audit:<seq>.
 *
 * Titles come from other people's systems (a commit message, a deploy name):
 * they are cleaned and capped here and fenced wherever they reach a model.
 */
import type { AuditEntry, AuditFilter } from './audit-log';
import { logger } from './logger';
import { resultToText } from './mcp-guy';
import { ReadOnlyRefusal, type ReadOnlyHub } from './read-only';

export type ChangeKind = 'deploy' | 'commit' | 'config' | 'scale';

export interface ChangeItem {
  kind: ChangeKind;
  /** Epoch ms. */
  at: number;
  title: string;
  source: { tool: string; id: string };
  /** 1 a commit, 2 a config change, 3 a deploy or scale action. */
  blastRadius: number;
  minutesBefore: number;
  score: number;
}

export interface ChangeSource {
  tool: string;
  args?: Record<string, unknown>;
  kind?: ChangeKind;
}

export interface SkippedSource {
  source: string;
  reason: string;
}

export interface CorrelationResult {
  changes: ChangeItem[];
  skipped: SkippedSource[];
  window: { from: number; to: number };
}

export interface CorrelateDeps {
  hub?: ReadOnlyHub;
  /** Deploy and commit list calls. Default: GitHub recent_commits, when the tool exists. */
  sources?: readonly ChangeSource[];
  audit?: { list(filter: AuditFilter): AuditEntry[] };
  /** Per source. */
  timeoutMs?: number;
  maxChanges?: number;
}

export const DEFAULT_CHANGE_SOURCES: readonly ChangeSource[] = [{ tool: 'recent_commits', args: {}, kind: 'commit' }];
export const DEFAULT_SOURCE_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_CHANGES = 20;
const MAX_TITLE = 200;

const BLAST: Record<ChangeKind, number> = { commit: 1, config: 2, deploy: 3, scale: 3 };

/** Approved tool calls that put new code or config live. */
export const DEPLOY_TOOLS: ReadonlySet<string> = new Set([
  'vercel_redeploy', 'railway_deploy', 'trigger_workflow', 'argocd_sync', 'argocd_sync_prune', 'argocd_rollback',
  'helm_upgrade', 'helm_rollback', 'k8s_apply', 'k8s_restart', 'k8s_patch_limits', 'terraform_apply', 'pulumi_up',
  'docker_compose_up', 'docker_restart', 'jenkins_trigger_build', 'azdo_run_pipeline', 'gitlab_retry_pipeline',
  'circleci_rerun_failed', 'cf_update_dns', 'cf_create_dns', 'cf_delete_dns',
]);

/** Approved tool calls that change capacity. */
export const SCALE_TOOLS: ReadonlySet<string> = new Set(['k8s_scale', 'do_resize', 'do_power_off', 'hz_poweroff']);

/** Shell commands (audit command_run) that scale or deploy. */
const SCALE_COMMANDS = ['kubectl scale', 'kubectl autoscale', 'docker compose up --scale', 'docker service scale'];
const DEPLOY_COMMANDS = ['kubectl apply', 'kubectl rollout', 'kubectl set image', 'helm upgrade', 'helm rollback', 'docker compose up', 'terraform apply', 'pulumi up'];

/** Which list tool gives which kind, when the source does not say. */
function guessKind(tool: string): ChangeKind {
  if (tool.includes('commit')) return 'commit';
  return 'deploy';
}

/** One line, printable, capped. */
export function cleanTitle(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f) || code === 0x2028 || code === 0x2029 ? ' ' : char;
  }
  out = out.split(' ').filter((part) => part !== '').join(' ');
  return out.length > MAX_TITLE ? out.slice(0, MAX_TITLE - 1) + '…' : out;
}

const HELM_TIME = new RegExp('^([0-9]{4}-[0-9]{2}-[0-9]{2}) ([0-9]{2}:[0-9]{2}:[0-9]{2})([.][0-9]+)? ([+-])([0-9]{2})([0-9]{2})');

/** ISO strings, epoch seconds or ms, and Helm's "2026-12-24 10:00:00.1 +0000 UTC". */
export function parseTime(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const direct = Date.parse(value);
  if (Number.isFinite(direct)) return direct;
  const helm = HELM_TIME.exec(value.trim());
  if (helm) {
    const iso = `${helm[1]}T${helm[2]}${(helm[3] ?? '').slice(0, 4)}${helm[4]}${helm[5]}:${helm[6]}`;
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

const TIME_KEYS = ['deployedAt', 'createdAt', 'created_at', 'date', 'updated', 'last_deployed', 'deployStartedAt', 'timestamp', 'time'];
const ID_KEYS = ['id', 'uid', 'sha', 'revision', 'name'];
const TITLE_KEYS = ['message', 'commit', 'description', 'chart', 'targetRevision', 'url', 'status', 'state'];

function str(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** The JSON inside a fenced tool result, or the whole text when it is not fenced. */
export function fencedJson(text: string): unknown {
  const NL = String.fromCharCode(10);
  const lines = text.split(NL);
  let body = text;
  const open = lines.findIndex((line) => line.startsWith('<<<VIGYL_DATA'));
  if (open !== -1) {
    const close = lines.findIndex((line, i) => i > open && line.startsWith('VIGYL_DATA>>>'));
    // Line after the label is the "this is data" notice.
    body = lines.slice(open + 2, close === -1 ? lines.length : close).join(NL);
  }
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

interface RawChange {
  at: number;
  id: string;
  title: string;
}

/** Every object in the tree that carries a time: a deploy, a commit, a revision. */
export function extractChanges(payload: unknown, limit = 200): RawChange[] {
  const out: RawChange[] = [];
  const seen = new Set<unknown>();
  const visit = (node: unknown, depth: number): void => {
    if (out.length >= limit || depth > 6 || node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const child of node) visit(child, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    let at: number | undefined;
    for (const key of TIME_KEYS) {
      at = parseTime(record[key]);
      if (at !== undefined) break;
    }
    if (at !== undefined) {
      const id = ID_KEYS.map((key) => str(record[key])).find((value) => value !== undefined) ?? 'unknown';
      const meta = record.meta as Record<string, unknown> | undefined;
      const title =
        TITLE_KEYS.map((key) => str(record[key])).find((value) => value !== undefined) ??
        str(meta?.commitMessage) ??
        id;
      out.push({ at, id: cleanTitle(id).slice(0, 80), title: cleanTitle(title) });
      return;
    }
    for (const value of Object.values(record)) visit(value, depth + 1);
  };
  visit(payload, 0);
  return out;
}

/** 0.6 x closeness + 0.4 x blast radius, both 0..1. */
export function scoreChange(at: number, blastRadius: number, spikeAt: number, windowMs: number): number {
  const closeness = windowMs <= 0 ? 1 : Math.max(0, Math.min(1, 1 - (spikeAt - at) / windowMs));
  return Math.round((0.6 * closeness + 0.4 * (blastRadius / 3)) * 1000) / 1000;
}

export function rankChanges(items: readonly Omit<ChangeItem, 'score' | 'minutesBefore'>[], spikeAt: number, windowMs: number): ChangeItem[] {
  return items
    .map((item) => ({
      ...item,
      minutesBefore: Math.round(((spikeAt - item.at) / 60_000) * 10) / 10,
      score: scoreChange(item.at, item.blastRadius, spikeAt, windowMs),
    }))
    .sort((a, b) => b.score - a.score || b.at - a.at || a.source.id.localeCompare(b.source.id));
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
      // Not unref'd: the finally clears it, and an unref'd deadline lets
      // Node 22 end the event loop with the race still pending.
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Changes the audit log saw in the window. */
export function auditChanges(entries: readonly AuditEntry[]): Array<Omit<ChangeItem, 'score' | 'minutesBefore'>> {
  const out: Array<Omit<ChangeItem, 'score' | 'minutesBefore'>> = [];
  for (const entry of entries) {
    const at = Date.parse(entry.at);
    if (!Number.isFinite(at)) continue;
    const id = `audit:${entry.seq}`;
    let kind: ChangeKind | undefined;
    let title = '';
    if (entry.type === 'config_changed') {
      kind = 'config';
      const keys = Array.isArray(entry.detail.keys) ? (entry.detail.keys as unknown[]).map(String).join(', ') : entry.target;
      title = `config changed: ${keys}`;
    } else if (entry.type === 'approval_granted' && entry.outcome === 'success') {
      if (SCALE_TOOLS.has(entry.target)) kind = 'scale';
      else if (DEPLOY_TOOLS.has(entry.target)) kind = 'deploy';
      else {
        const lower = entry.target.toLowerCase();
        if (SCALE_COMMANDS.some((needle) => lower.includes(needle))) kind = 'scale';
        else if (DEPLOY_COMMANDS.some((needle) => lower.includes(needle))) kind = 'deploy';
      }
      title = `approved ${entry.target} (by ${entry.actor})`;
    } else if (entry.type === 'command_run' && entry.outcome === 'success') {
      const lower = entry.target.toLowerCase();
      if (SCALE_COMMANDS.some((needle) => lower.includes(needle))) kind = 'scale';
      else if (DEPLOY_COMMANDS.some((needle) => lower.includes(needle))) kind = 'deploy';
      title = `ran ${entry.target}`;
    }
    if (kind === undefined) continue;
    out.push({ kind, at, title: cleanTitle(title), source: { tool: 'audit', id }, blastRadius: BLAST[kind] });
  }
  return out;
}

/**
 * What changed in the `windowMin` minutes up to `spikeAt`, ranked. Never
 * throws for a source: those are skipped and listed.
 */
export async function correlateChanges(spikeAt: number, windowMin = 30, deps: CorrelateDeps = {}): Promise<CorrelationResult> {
  const windowMs = Math.max(1, windowMin) * 60_000;
  const from = spikeAt - windowMs;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS;
  const skipped: SkippedSource[] = [];
  const found: Array<Omit<ChangeItem, 'score' | 'minutesBefore'>> = [];
  const inWindow = (at: number): boolean => at >= from && at <= spikeAt;

  const sources = deps.sources ?? DEFAULT_CHANGE_SOURCES;
  const hub = deps.hub;
  await Promise.all(
    sources.map(async (source) => {
      if (hub === undefined) {
        skipped.push({ source: source.tool, reason: 'no MCP servers' });
        return;
      }
      // Not connected or not configured: skipped quietly, without a refusal on record.
      if (!hub.knows(source.tool)) {
        skipped.push({ source: source.tool, reason: 'not configured' });
        return;
      }
      try {
        const result = await withTimeout(hub.callTool(source.tool, source.args ?? {}), timeoutMs);
        if (result.isError === true) {
          skipped.push({ source: source.tool, reason: 'the tool returned an error' });
          return;
        }
        const kind = source.kind ?? guessKind(source.tool);
        for (const raw of extractChanges(fencedJson(resultToText(result)))) {
          if (!inWindow(raw.at)) continue;
          found.push({ kind, at: raw.at, title: raw.title, source: { tool: source.tool, id: raw.id }, blastRadius: BLAST[kind] });
        }
      } catch (err) {
        const reason = err instanceof ReadOnlyRefusal ? `refused: ${err.message}` : err instanceof Error ? err.message : String(err);
        skipped.push({ source: source.tool, reason });
      }
    }),
  );

  if (deps.audit === undefined) {
    skipped.push({ source: 'audit', reason: 'no audit log' });
  } else {
    try {
      found.push(...auditChanges(deps.audit.list({ since: from, until: spikeAt })).filter((item) => inWindow(item.at)));
    } catch (err) {
      skipped.push({ source: 'audit', reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const ranked = rankChanges(found, spikeAt, windowMs).slice(0, deps.maxChanges ?? DEFAULT_MAX_CHANGES);
  logger.info('Changes correlated', { changes: ranked.length, skipped: skipped.length });
  return { changes: ranked, skipped: skipped.sort((a, b) => a.source.localeCompare(b.source)), window: { from, to: spikeAt } };
}

