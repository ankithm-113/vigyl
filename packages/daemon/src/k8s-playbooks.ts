/**
 * Kubernetes self-heal playbooks (Month 11, feature 10).
 *
 * A playbook is a short, fixed plan for one failure Kubernetes reports by name:
 * OOMKilled, CrashLoopBackOff, ImagePullBackOff, a pod stuck on an unbound
 * volume claim, a failing readiness probe. Evidence comes from the Kubernetes
 * MCP server's k8s_list_pods (waitingReason, lastTerminationReason) and
 * k8s_events; nothing here talks to a cluster directly.
 *
 * The rules, each one the reason this file exists rather than a loop that asks
 * the model what to run:
 *
 *   - Read steps run straight through the MCP hub, but only when toolGate agrees
 *     the tool is read-only. A step labelled "read" whose tool is not is asked
 *     about like a write (fail closed: the label is ours, the tool is not).
 *   - Every write step goes to the daemon's tool approval store, the same one a
 *     routed MCP call uses (correction X-1). Nothing runs until a person says
 *     yes; a denial or an approval nobody answers stops the playbook there, and
 *     the stop is reported.
 *   - At most HARD_MAX_RETRIES (3) write attempts per incident, however often
 *     the playbook is started again for it.
 *   - No playbook ever calls a destructive tool (k8s_apply, k8s_delete_pod, or
 *     anything a server declares destructive). For a crash loop the playbook
 *     reports the evidence; a code fix goes through the supervisor's normal
 *     patch path when the failing command is run in the workspace.
 */
import { logger } from './logger';
import { toolGate, type McpTool, type McpToolCall } from './mcp-guy';
import { HARD_MAX_RETRIES } from './self-heal';
import type { ApprovalDelegate, ApprovalOwner } from './hitl';
import type { ApprovalRequiredResult, CommandResult } from './daemon';

const NL = String.fromCharCode(10);

export type StepRisk = 'read' | 'write' | 'destructive';

/** What one unhealthy pod looks like, from k8s_list_pods and k8s_events. */
export interface PodEvidence {
  namespace: string;
  pod: string;
  phase?: string;
  restarts: number;
  /** The failing container, when the server reports containers. */
  container?: string;
  waitingReason?: string;
  lastTerminationReason?: string;
  /** "1/2" style, when the server reports it. */
  ready?: string;
  /** Inferred from the pod name, or the one the person named. */
  deployment?: string;
  /** Event lines about this pod, newest first. */
  events: string[];
}

/** What a step's arguments are built from. */
export interface PlaybookContext {
  namespace: string;
  pod: string;
  deployment?: string;
  container?: string;
  memoryIncreasePercent: number;
}

export interface PlannedStep {
  /** The MCP tool. A step without one is a note shown in the report. */
  tool?: string;
  risk: StepRisk;
  /** One line for the report and the approval request. */
  why: string;
  /** The tool's arguments; undefined when something they need is unknown, which skips the step. */
  args?: (ctx: PlaybookContext) => Record<string, unknown> | undefined;
}

export interface Playbook {
  id: string;
  match: (evidence: PodEvidence) => boolean;
  /** Plain language, shown to the person. */
  diagnose: string;
  steps: PlannedStep[];
}

/** Never called from a playbook, whatever a playbook or a server says. */
export const NEVER_FROM_PLAYBOOK: ReadonlySet<string> = new Set(['k8s_apply', 'k8s_delete_pod']);

/** The pseudo tool an approval to START a playbook carries; never sent to a server. */
export const PLAYBOOK_START_TOOL = 'vigyl_k8s_playbook';

const lower = (value: string | undefined): string => (value ?? '').toLowerCase();
const eventsMention = (e: PodEvidence, needle: string): boolean =>
  e.events.some((line) => line.toLowerCase().includes(needle.toLowerCase()));

const logsArgs = (tail: number, previous: boolean) => (ctx: PlaybookContext) => ({
  pod: ctx.pod,
  namespace: ctx.namespace,
  tail,
  previous,
  ...(ctx.container === undefined ? {} : { container: ctx.container }),
});
const eventsArgs = (ctx: PlaybookContext) => ({ namespace: ctx.namespace, name: ctx.pod });
const describePodArgs = (ctx: PlaybookContext) => ({ kind: 'pod', name: ctx.pod, namespace: ctx.namespace });
const rolloutArgs = (ctx: PlaybookContext) =>
  ctx.deployment === undefined ? undefined : { deployment: ctx.deployment, namespace: ctx.namespace };

/** Order matters: an OOMKilled pod is usually in CrashLoopBackOff too, and OOM is the better diagnosis. */
export const K8S_PLAYBOOKS: readonly Playbook[] = [
  {
    id: 'oomkilled',
    match: (e) => e.lastTerminationReason === 'OOMKilled' || e.waitingReason === 'OOMKilled',
    diagnose: 'The container ran out of memory and was killed (OOMKilled).',
    steps: [
      { tool: 'k8s_logs', risk: 'read', why: 'Read the log of the container that was killed', args: logsArgs(200, true) },
      {
        tool: 'k8s_patch_limits',
        risk: 'write',
        why: 'Raise the container memory limit',
        args: (ctx) =>
          ctx.deployment === undefined || ctx.container === undefined
            ? undefined
            : {
                deployment: ctx.deployment,
                namespace: ctx.namespace,
                container: ctx.container,
                memoryIncreasePercent: ctx.memoryIncreasePercent,
              },
      },
      { tool: 'k8s_rollout_status', risk: 'read', why: 'Check the rollout that the new limit starts', args: rolloutArgs },
    ],
  },
  {
    id: 'crashloop',
    match: (e) => e.waitingReason === 'CrashLoopBackOff',
    diagnose: 'The app crashes as it starts (CrashLoopBackOff).',
    steps: [
      { tool: 'k8s_logs', risk: 'read', why: 'Read the log of the crashed container', args: logsArgs(300, true) },
      { tool: 'k8s_events', risk: 'read', why: 'Read the pod events', args: eventsArgs },
      {
        risk: 'read',
        why:
          'Vigyl does not change a crashing app on its own. If the cause is in this workspace, ask Vigyl to run the ' +
          'failing command here: the supervisor proposes a patch, and nothing is written without the usual checks.',
      },
    ],
  },
  {
    id: 'imagepull',
    match: (e) => e.waitingReason === 'ImagePullBackOff' || e.waitingReason === 'ErrImagePull',
    diagnose: 'The image cannot be pulled: the tag does not exist or the registry refused the pull secret.',
    steps: [
      { tool: 'k8s_events', risk: 'read', why: 'Read the pull errors', args: eventsArgs },
      { tool: 'k8s_describe', risk: 'read', why: 'Read which image and pull secret the pod uses', args: describePodArgs },
      {
        risk: 'read',
        why: 'Check that the tag exists in the registry and that the pull secret is valid. Vigyl changes neither.',
      },
    ],
  },
  {
    id: 'pvc-pending',
    match: (e) =>
      lower(e.phase) === 'pending' && (eventsMention(e, 'persistentvolumeclaim') || eventsMention(e, 'unbound')),
    diagnose: 'The pod is waiting for a volume: its PersistentVolumeClaim is not bound.',
    steps: [
      { tool: 'k8s_describe', risk: 'read', why: 'Read which claim the pod waits for', args: describePodArgs },
      { tool: 'k8s_events', risk: 'read', why: 'Read the scheduling events', args: eventsArgs },
      {
        risk: 'read',
        why: 'Check the StorageClass and whether a volume can be provisioned. Vigyl does not create volumes.',
      },
    ],
  },
  {
    id: 'readiness',
    match: (e) => eventsMention(e, 'readiness probe failed'),
    diagnose: 'The readiness probe keeps failing, so the pod gets no traffic.',
    steps: [
      { tool: 'k8s_describe', risk: 'read', why: 'Read the probe settings', args: describePodArgs },
      { tool: 'k8s_logs', risk: 'read', why: 'Read the current log', args: logsArgs(200, false) },
      { tool: 'k8s_restart', risk: 'write', why: 'Restart the deployment (a rolling restart)', args: rolloutArgs },
      { tool: 'k8s_rollout_status', risk: 'read', why: 'Check the restart finished', args: rolloutArgs },
    ],
  },
];

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

/** The JSON inside a fenced tool result: from the first brace or bracket to the last. */
export function extractJson(text: string): unknown {
  const starts = [text.indexOf('{'), text.indexOf('[')].filter((i) => i !== -1);
  if (starts.length === 0) return undefined;
  const start = Math.min(...starts);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

function isAlnum(part: string): boolean {
  for (const char of part) {
    const code = char.charCodeAt(0);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 122))) return false;
  }
  return part.length > 0;
}

/**
 * "api-7d9f8b6c5d-x2k4q" -> "api": a Deployment's pods end in the ReplicaSet
 * hash and a 5-character suffix. Anything else gives undefined, and a step
 * that needs the deployment is skipped rather than guessed.
 */
export function deploymentFromPod(pod: string): string | undefined {
  const parts = pod.split('-');
  if (parts.length < 3) return undefined;
  const suffix = parts[parts.length - 1]!;
  const hash = parts[parts.length - 2]!;
  if (suffix.length !== 5 || !isAlnum(suffix)) return undefined;
  if (hash.length < 5 || hash.length > 10 || !isAlnum(hash)) return undefined;
  const name = parts.slice(0, -2).join('-');
  return name === '' ? undefined : name;
}

function notAllReady(value: unknown): boolean {
  if (value === false) return true;
  if (typeof value !== 'string') return false;
  const [have, want] = value.split('/').map((n) => Number(n));
  return Number.isFinite(have) && Number.isFinite(want) && (want ?? 0) > 0 && (have ?? 0) < (want ?? 0);
}

/**
 * Unhealthy pods from a k8s_list_pods result. Accepts both shapes: reasons on
 * the pod (the contract) and reasons per container (what the server sends).
 */
export function parsePods(text: string, namespace: string): PodEvidence[] {
  const json = extractJson(text) as { pods?: unknown } | unknown[] | undefined;
  const pods = Array.isArray(json) ? json : Array.isArray((json as { pods?: unknown })?.pods) ? ((json as { pods: unknown[] }).pods) : [];
  const out: PodEvidence[] = [];
  for (const raw of pods) {
    if (raw === null || typeof raw !== 'object') continue;
    const pod = raw as Record<string, unknown>;
    const name = str(pod['name']);
    if (name === undefined) continue;
    const containers = Array.isArray(pod['containers']) ? (pod['containers'] as Array<Record<string, unknown>>) : [];
    const failing =
      containers.find((c) => str(c['waitingReason']) !== undefined) ??
      containers.find((c) => {
        const reason = str(c['lastTerminationReason']);
        return reason !== undefined && reason !== 'Completed';
      }) ??
      containers.find((c) => c['ready'] === false);
    const waitingReason = str(pod['waitingReason']) ?? str(failing?.['waitingReason']);
    const lastTerminationReason = str(pod['lastTerminationReason']) ?? str(failing?.['lastTerminationReason']);
    const phase = str(pod['phase']);
    const restarts = typeof pod['restarts'] === 'number' ? pod['restarts'] : 0;
    const container = str(failing?.['name']) ?? (containers.length === 1 ? str(containers[0]?.['name']) : undefined);
    const unhealthy =
      waitingReason !== undefined ||
      (lastTerminationReason !== undefined && lastTerminationReason !== 'Completed') ||
      lower(phase) === 'pending' ||
      lower(phase) === 'failed' ||
      notAllReady(pod['ready']);
    if (!unhealthy) continue;
    const deployment = deploymentFromPod(name);
    out.push({
      namespace,
      pod: name,
      restarts,
      events: [],
      ...(phase === undefined ? {} : { phase }),
      ...(container === undefined ? {} : { container }),
      ...(waitingReason === undefined ? {} : { waitingReason }),
      ...(lastTerminationReason === undefined ? {} : { lastTerminationReason }),
      ...(typeof pod['ready'] === 'string' ? { ready: pod['ready'] } : {}),
      ...(deployment === undefined ? {} : { deployment }),
    });
  }
  return out;
}

/** Event lines about one pod, from a k8s_events result. */
export function eventsForPod(text: string, pod: string): string[] {
  const json = extractJson(text) as { events?: unknown } | unknown[] | undefined;
  const events = Array.isArray(json) ? json : Array.isArray((json as { events?: unknown })?.events) ? (json as { events: unknown[] }).events : [];
  const lines: string[] = [];
  for (const raw of events) {
    if (raw === null || typeof raw !== 'object') continue;
    const event = raw as Record<string, unknown>;
    const object = str(event['object']) ?? '';
    const message = str(event['message']) ?? '';
    if (object !== 'Pod/' + pod && !message.includes(pod)) continue;
    lines.push([str(event['reason']), message].filter(Boolean).join(': '));
  }
  return lines;
}

export function matchPlaybook(evidence: PodEvidence, playbooks: readonly Playbook[] = K8S_PLAYBOOKS): Playbook | undefined {
  return playbooks.find((playbook) => playbook.match(evidence));
}

/** One line about a pod, for reports and notifications. */
export function describeEvidence(e: PodEvidence): string {
  const facts = [
    e.phase === undefined ? undefined : 'phase ' + e.phase,
    e.waitingReason === undefined ? undefined : 'waiting: ' + e.waitingReason,
    e.lastTerminationReason === undefined ? undefined : 'last terminated: ' + e.lastTerminationReason,
    e.ready === undefined ? undefined : 'ready ' + e.ready,
    'restarts ' + e.restarts,
  ].filter((fact): fact is string => fact !== undefined);
  return 'Pod ' + e.pod + ' in ' + e.namespace + ': ' + facts.join(', ');
}

// ---------------------------------------------------------------------------
// Names and the command
// ---------------------------------------------------------------------------

/** A Kubernetes DNS label: lowercase letters, digits and hyphens, 1-63, no hyphen at either end. */
export const K8S_NAME_PATTERN = new RegExp('^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$');

export function isK8sName(value: string): boolean {
  return K8S_NAME_PATTERN.test(value);
}

export const K8S_USAGE = 'Usage: /k8s heal <namespace> [deployment]';

export type K8sCommand = { action: 'heal'; namespace: string; deployment?: string } | { action: 'usage'; message: string };

function words(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const char of text) {
    if (char.charCodeAt(0) <= 32) {
      if (current !== '') out.push(current);
      current = '';
    } else current += char;
  }
  if (current !== '') out.push(current);
  return out;
}

/** "/k8s heal <namespace> [deployment]", a usage message for a malformed /k8s, or undefined for anything else. */
export function parseK8sCommand(text: string): K8sCommand | undefined {
  const parts = words(text.trim());
  if (parts[0]?.toLowerCase() !== '/k8s') return undefined;
  const [, action, namespace, deployment, ...rest] = parts;
  if (action?.toLowerCase() !== 'heal' || namespace === undefined || rest.length > 0) {
    return { action: 'usage', message: K8S_USAGE };
  }
  if (!isK8sName(namespace) || (deployment !== undefined && !isK8sName(deployment))) {
    return { action: 'usage', message: 'Names are lowercase letters, digits and hyphens (at most 63). ' + K8S_USAGE };
  }
  return { action: 'heal', namespace, ...(deployment === undefined ? {} : { deployment }) };
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

/** What the runner needs from the MCP hub. The daemon passes its own. */
export interface PlaybookHub {
  findTool(name: string): McpTool | undefined;
  /** An allowed call; the daemon's runTool, so counts and health stay right. */
  callTool(call: McpToolCall): Promise<{ text: string; isError: boolean }>;
}

export interface PlaybookRunOptions {
  owner?: ApprovalOwner;
  delegates?: readonly ApprovalDelegate[];
  onProgress?: (line: string) => void;
}

/** The daemon's tool approval store, behind one call. */
export type PlaybookApprovalRequest = (
  call: McpToolCall,
  reasons: string[],
  options: PlaybookRunOptions,
) => ApprovalRequiredResult;

export interface Scheduled {
  cancel(): void;
}

export interface PlaybookRunnerOptions {
  hub: PlaybookHub;
  requestApproval: PlaybookApprovalRequest;
  /** hitl.require_for: keywords that make a read ask too. */
  triggers?: readonly string[];
  memoryIncreasePercent?: number;
  /** Write attempts per incident; never more than HARD_MAX_RETRIES. */
  maxWriteAttempts?: number;
  playbooks?: readonly Playbook[];
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => Scheduled;
  /** A playbook stopped because nobody answered: where the report goes. */
  onStopped?: (report: string) => void;
}

type IncidentStatus = 'idle' | 'running' | 'waiting' | 'stopped' | 'done';

interface Incident {
  key: string;
  playbook: Playbook;
  evidence: PodEvidence;
  ctx: PlaybookContext;
  writeAttempts: number;
  log: string[];
  status: IncidentStatus;
  lastActivity: number;
}

interface Pending {
  kind: 'start' | 'step';
  incident: Incident;
  /** For a step: the step it asked about. */
  stepIndex: number;
  call: McpToolCall;
  timer: Scheduled | undefined;
}

/** An incident forgets its write attempts this long after its last activity. */
export const INCIDENT_MEMORY_MS = 60 * 60_000;

/** How much of one read result goes into the report. */
export const REPORT_RESULT_CHARS = 1_200;

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max) + ' ... (' + (text.length - max) + ' more characters)';
}

function defaultSchedule(fn: () => void, ms: number): Scheduled {
  const timer = setTimeout(fn, Math.max(0, ms));
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
}

export class PlaybookRunner {
  private readonly hub: PlaybookHub;
  private readonly requestApproval: PlaybookApprovalRequest;
  private readonly triggers: readonly string[];
  private readonly memoryIncreasePercent: number;
  private readonly maxWrites: number;
  private readonly playbooks: readonly Playbook[];
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => Scheduled;
  private readonly onStopped: ((report: string) => void) | undefined;
  private readonly incidents = new Map<string, Incident>();
  private readonly pending = new Map<string, Pending>();
  /** Incidents the monitor hook already asked about, and when. */
  private readonly proposed = new Map<string, number>();

  constructor(options: PlaybookRunnerOptions) {
    this.hub = options.hub;
    this.requestApproval = options.requestApproval;
    this.triggers = options.triggers ?? [];
    this.memoryIncreasePercent = Math.max(1, Math.min(100, options.memoryIncreasePercent ?? 25));
    this.maxWrites = Math.max(0, Math.min(options.maxWriteAttempts ?? HARD_MAX_RETRIES, HARD_MAX_RETRIES));
    this.playbooks = options.playbooks ?? K8S_PLAYBOOKS;
    this.now = options.now ?? Date.now;
    this.schedule = options.schedule ?? defaultSchedule;
    this.onStopped = options.onStopped;
  }

  /** Approvals this runner is waiting on. */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** Is this approval one of the runner's (a playbook start or step)? */
  owns(approvalId: string): boolean {
    return this.pending.has(approvalId);
  }

  /**
   * Read the namespace's pods and their events. Read-only: a tool the gate
   * would ask about is not called, and the scan says why.
   */
  async triage(namespace: string, deployment?: string): Promise<{ incidents: Array<{ evidence: PodEvidence; playbook: Playbook | undefined }>; problem?: string }> {
    const listed = await this.read('k8s_list_pods', { namespace });
    if (typeof listed === 'string') return { incidents: [], problem: listed };
    let pods = parsePods(listed.text, namespace);
    if (deployment !== undefined) {
      pods = pods
        .filter((p) => p.deployment === deployment || p.pod.startsWith(deployment + '-'))
        .map((p) => ({ ...p, deployment }));
    }
    if (pods.length > 0) {
      const events = await this.read('k8s_events', { namespace, limit: 100 });
      if (typeof events !== 'string') for (const pod of pods) pod.events = eventsForPod(events.text, pod.pod);
    }
    return { incidents: pods.map((evidence) => ({ evidence, playbook: matchPlaybook(evidence, this.playbooks) })) };
  }

  /** "/k8s heal <namespace> [deployment]". */
  async heal(namespace: string, deployment: string | undefined, options: PlaybookRunOptions = {}): Promise<CommandResult> {
    options.onProgress?.('Reading pods in ' + namespace + '...');
    const scan = await this.triage(namespace, deployment);
    if (scan.problem !== undefined) return { status: 'rejected', reason: scan.problem };
    const where = deployment === undefined ? namespace : namespace + '/' + deployment;
    if (scan.incidents.length === 0) {
      return this.report('k8s heal ' + where, 'No unhealthy pods in ' + where + '.', false);
    }
    const matched = scan.incidents.filter((i) => i.playbook !== undefined);
    if (matched.length === 0) {
      const lines = ['No playbook fits what these pods report, so nothing was run:', ...scan.incidents.map((i) => '- ' + describeEvidence(i.evidence))];
      return this.report('k8s heal ' + where, lines.join(NL), false);
    }
    const first = matched[0]!;
    const incident = this.incidentFor(first.evidence, first.playbook!);
    if (incident.status === 'waiting') {
      return { status: 'rejected', reason: 'The ' + incident.playbook.id + ' playbook for ' + incident.evidence.pod + ' is already waiting for an approval.' };
    }
    const others = matched.slice(1).map((i) => i.evidence.pod + ' (' + i.playbook!.id + ')');
    if (others.length > 0) incident.log.push('Also unhealthy, not handled in this run: ' + others.join(', ') + '.');
    return this.run(incident, 0, options);
  }

  /**
   * The monitor hook: find incidents in these namespaces and, for each one not
   * asked about in the last hour, ask a person whether to start its playbook.
   * Nothing runs here but reads.
   */
  async proposeIncidents(namespaces: readonly string[], options: PlaybookRunOptions = {}): Promise<Array<{ text: string; approval: ApprovalRequiredResult }>> {
    const out: Array<{ text: string; approval: ApprovalRequiredResult }> = [];
    const now = this.now();
    for (const [key, at] of this.proposed) if (now - at >= INCIDENT_MEMORY_MS) this.proposed.delete(key);
    for (const namespace of namespaces) {
      const scan = await this.triage(namespace);
      if (scan.problem !== undefined) {
        logger.warn('Kubernetes playbook scan skipped a namespace', { namespace, reason: scan.problem });
        continue;
      }
      for (const found of scan.incidents) {
        if (found.playbook === undefined) continue;
        const incident = this.incidentFor(found.evidence, found.playbook);
        if (this.proposed.has(incident.key) || incident.status === 'waiting' || incident.status === 'running') continue;
        this.proposed.set(incident.key, now);
        const text = describeEvidence(found.evidence) + '. ' + found.playbook.diagnose + ' Start the ' + found.playbook.id + ' playbook?';
        const call: McpToolCall = {
          tool: PLAYBOOK_START_TOOL,
          serverId: 'vigyl',
          args: { namespace, pod: found.evidence.pod, playbook: found.playbook.id },
          description: text,
        };
        const approval = this.requestApproval(call, ['Vigyl found this on its own; it starts a playbook only when a person says yes'], options);
        incident.status = 'waiting';
        this.track(approval, { kind: 'start', incident, stepIndex: -1, call, timer: undefined });
        out.push({ text, approval });
      }
    }
    return out;
  }

  /**
   * The daemon claimed one of the runner's approvals (owner and expiry already
   * checked by the approval store). A start runs the playbook; a step runs the
   * approved call and carries on. Undefined when the id is not the runner's.
   */
  async approved(approvalId: string, options: PlaybookRunOptions = {}): Promise<CommandResult | undefined> {
    const pending = this.pending.get(approvalId);
    if (pending === undefined) return undefined;
    this.pending.delete(approvalId);
    pending.timer?.cancel();
    const incident = pending.incident;
    incident.status = 'running';
    incident.lastActivity = this.now();
    if (pending.kind === 'start') return this.run(incident, 0, options);

    const step = incident.playbook.steps[pending.stepIndex]!;
    options.onProgress?.('Approved: ' + step.why + '...');
    const result = await this.hub.callTool(pending.call);
    incident.log.push('[' + step.risk + ', approved] ' + pending.call.tool + ': ' + clip(result.text, REPORT_RESULT_CHARS));
    if (result.isError) {
      incident.log.push('The approved step failed, so the playbook stopped there.');
      return this.finish(incident, 'stopped', true);
    }
    return this.run(incident, pending.stepIndex + 1, options);
  }

  /** A person said no. Returns the report, or undefined when the id is not the runner's. */
  denied(approvalId: string): string | undefined {
    const pending = this.pending.get(approvalId);
    if (pending === undefined) return undefined;
    this.pending.delete(approvalId);
    pending.timer?.cancel();
    pending.incident.log.push(
      pending.kind === 'start' ? 'Not started: the playbook was declined.' : 'Denied: ' + pending.call.tool + '. The playbook stopped there.',
    );
    pending.incident.status = 'stopped';
    return this.reportText(pending.incident);
  }

  /** Daemon stop: drop timers and pending state. */
  clear(): void {
    for (const pending of this.pending.values()) pending.timer?.cancel();
    this.pending.clear();
    this.incidents.clear();
    this.proposed.clear();
  }

  // -------------------------------------------------------------------------

  private incidentFor(evidence: PodEvidence, playbook: Playbook): Incident {
    const now = this.now();
    for (const [key, incident] of this.incidents) {
      if (incident.status !== 'waiting' && now - incident.lastActivity >= INCIDENT_MEMORY_MS) this.incidents.delete(key);
    }
    const key = evidence.namespace + '/' + (evidence.deployment ?? evidence.pod) + '/' + playbook.id;
    const known = this.incidents.get(key);
    const ctx: PlaybookContext = {
      namespace: evidence.namespace,
      pod: evidence.pod,
      memoryIncreasePercent: this.memoryIncreasePercent,
      ...(evidence.deployment === undefined ? {} : { deployment: evidence.deployment }),
      ...(evidence.container === undefined ? {} : { container: evidence.container }),
    };
    if (known !== undefined) {
      if (known.status !== 'waiting') {
        // Same incident, fresh evidence and a fresh report; the write count stays.
        known.evidence = evidence;
        known.ctx = ctx;
        known.log = [];
        known.lastActivity = now;
      }
      return known;
    }
    const incident: Incident = { key, playbook, evidence, ctx, writeAttempts: 0, log: [], status: 'idle', lastActivity: now };
    this.incidents.set(key, incident);
    return incident;
  }

  /** A gated read: the result, or why it was not called. */
  private async read(tool: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean } | string> {
    const known = this.hub.findTool(tool);
    if (known === undefined) {
      return 'The Kubernetes tools are not connected (' + tool + ' is missing). Add the kubernetes server under mcp_servers.';
    }
    const call: McpToolCall = { tool, serverId: known.serverId, args, description: tool };
    if (toolGate(known, call, this.triggers).needsApproval) return tool + ' is not read-only here, so the scan did not call it.';
    const result = await this.hub.callTool(call);
    if (result.isError) return tool + ' failed: ' + clip(result.text, 300);
    return result;
  }

  private destructive(step: PlannedStep): boolean {
    if (step.tool === undefined) return false;
    return step.risk === 'destructive' || NEVER_FROM_PLAYBOOK.has(step.tool) || this.hub.findTool(step.tool)?.destructive === true;
  }

  private async run(incident: Incident, from: number, options: PlaybookRunOptions): Promise<CommandResult> {
    const { playbook, ctx } = incident;
    incident.status = 'running';
    if (from === 0) {
      incident.log.unshift(describeEvidence(incident.evidence), 'Diagnosis: ' + playbook.diagnose);
    }
    for (let index = from; index < playbook.steps.length; index++) {
      const step = playbook.steps[index]!;
      if (step.tool === undefined) {
        incident.log.push('Note: ' + step.why);
        continue;
      }
      if (this.destructive(step)) {
        incident.log.push('Refused: ' + step.tool + ' is destructive, and a playbook never runs a destructive tool.');
        continue;
      }
      const args = step.args?.(ctx) ?? (step.args === undefined ? {} : undefined);
      if (args === undefined) {
        incident.log.push('Skipped: ' + step.why + ' (' + step.tool + '): the deployment or container name is not known. Run /k8s heal ' + ctx.namespace + ' <deployment>.');
        continue;
      }
      const tool = this.hub.findTool(step.tool);
      if (tool === undefined) {
        incident.log.push('Stopped: ' + step.tool + ' is not connected.');
        return this.finish(incident, 'stopped', true);
      }
      const call: McpToolCall = {
        tool: step.tool,
        serverId: tool.serverId,
        args,
        description: 'Playbook ' + playbook.id + ' for ' + ctx.pod + ': ' + step.why + '.',
      };
      const gate = toolGate(tool, call, this.triggers);
      if (step.risk === 'read' && !gate.needsApproval) {
        options.onProgress?.(step.why + '...');
        const result = await this.hub.callTool(call);
        incident.log.push('[read] ' + step.tool + (result.isError ? ' failed: ' : ': ') + clip(result.text, REPORT_RESULT_CHARS));
        continue;
      }

      // A write, or a read the gate would not let through on its own.
      if (incident.writeAttempts >= this.maxWrites) {
        incident.log.push(
          'Stopped: this incident already had ' + incident.writeAttempts + ' write attempts, the most a playbook may make (' + this.maxWrites + ').',
        );
        return this.finish(incident, 'stopped', true);
      }
      incident.writeAttempts += 1;
      const reasons = gate.reasons.length > 0 ? [...gate.reasons] : ['a playbook step that changes the cluster always asks'];
      const approval = this.requestApproval(
        { ...call, description: call.description + ' ' + playbook.diagnose },
        reasons,
        options,
      );
      incident.status = 'waiting';
      incident.lastActivity = this.now();
      incident.log.push('Waiting for approval: ' + step.tool + ' ' + JSON.stringify(args) + '.');
      this.track(approval, { kind: 'step', incident, stepIndex: index, call, timer: undefined });
      options.onProgress?.(this.reportText(incident));
      return approval;
    }
    return this.finish(incident, 'done', false);
  }

  private track(approval: ApprovalRequiredResult, pending: Pending): void {
    const id = approval.approvalId;
    pending.timer = this.schedule(() => this.expired(id), approval.expiresAt - this.now() + 1_000);
    this.pending.set(id, pending);
  }

  /** Nobody answered in time: stop, and say so. */
  private expired(approvalId: string): void {
    const pending = this.pending.get(approvalId);
    if (pending === undefined) return;
    this.pending.delete(approvalId);
    const incident = pending.incident;
    incident.status = 'stopped';
    incident.log.push(
      pending.kind === 'start'
        ? 'Nobody answered, so the playbook was not started.'
        : 'Nobody answered the approval for ' + pending.call.tool + ', so the playbook stopped there.',
    );
    const report = this.reportText(incident);
    logger.info('Kubernetes playbook stopped: approval not answered', { playbook: incident.playbook.id, pod: incident.ctx.pod });
    try {
      this.onStopped?.(report);
    } catch (err) {
      logger.warn('Playbook stop listener failed', { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  private reportText(incident: Incident): string {
    return incident.log.join(NL);
  }

  private finish(incident: Incident, status: 'done' | 'stopped', isError: boolean): CommandResult {
    incident.status = status;
    incident.lastActivity = this.now();
    if (status === 'done') incident.log.push('Playbook ' + incident.playbook.id + ' finished.');
    return this.report('Playbook ' + incident.playbook.id + ' for ' + incident.ctx.pod, this.reportText(incident), isError);
  }

  private report(description: string, text: string, isError: boolean): CommandResult {
    return { status: 'tool_result', tool: 'k8s_playbook', description, text, isError };
  }
}

/** Every tool a built-in playbook may call, for docs and tests. */
export function playbookTools(playbooks: readonly Playbook[] = K8S_PLAYBOOKS): string[] {
  return [...new Set(playbooks.flatMap((p) => p.steps.map((s) => s.tool).filter((t): t is string => t !== undefined)))];
}

