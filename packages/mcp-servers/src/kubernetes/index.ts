#!/usr/bin/env node
/**
 * Kubernetes MCP server: pods, logs, events and rollouts, plus approved scale,
 * restart, limit patches, apply and pod deletion.
 *
 * It wraps the kubectl the operator already uses rather than a client library:
 * no dependency (the JavaScript client pulls in native code), and every
 * kubeconfig auth plugin (EKS, GKE, AKS exec) works as it does in a terminal.
 * kubectl runs through execFile with an argument array, never a shell, and
 * every name is checked against Kubernetes naming rules first, so nothing a
 * caller sends can become a flag.
 */
import { SERVER_VERSION } from '../shared/version';
import { execFile } from 'node:child_process';
import * as path from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { isDnsLabel, isDnsSubdomain } from '../shared/k8s-names';
import { riskAnnotations, riskLabel, type Risk } from '../shared/risk';
import { asUntrustedData, capSize, dataResult, errorResult } from '../shared/untrusted';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

type RegisterTool = (
  name: string,
  config: {
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  },
  handler: (args: never) => Promise<ToolResult>,
) => void;

const SERVER_NAME = 'vigyl-kubernetes';
const VERSION = SERVER_VERSION;
const NL = String.fromCharCode(10);

/** Per tool call, all kubectl runs together: below the daemon's 35 s tool timeout. */
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_LOG_BYTES = 20_000;
const MAX_MANIFEST_BYTES = 200_000;

/** Only `read` runs without a person (X-1); the daemon's ALWAYS_APPROVE names the rest too. */
export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  k8s_list_pods: 'read',
  k8s_describe: 'read',
  k8s_logs: 'read',
  k8s_events: 'read',
  k8s_rollout_status: 'read',
  k8s_scale: 'write',
  k8s_restart: 'write',
  k8s_patch_limits: 'write',
  k8s_apply: 'destructive',
  k8s_delete_pod: 'destructive',
  // Part 2, feature 89 (the canary helper): reads, a step promote and an abort, and the full promote.
  k8s_get_deployment: 'read',
  k8s_argo_rollouts_available: 'read',
  k8s_argo_rollout_status: 'read',
  k8s_argo_promote: 'write',
  k8s_argo_abort: 'write',
  k8s_argo_promote_full: 'destructive',
});

/**
 * Kinds that live outside any namespace and change the whole cluster. Refused
 * unless the operator sets KUBE_ALLOW_CLUSTER_SCOPED=1; any other kind the
 * server dry-run shows without a namespace is refused the same way.
 */
export const CLUSTER_SCOPED_KINDS: ReadonlySet<string> = new Set([
  'Namespace', 'ClusterRole', 'ClusterRoleBinding', 'CustomResourceDefinition',
  'PersistentVolume', 'StorageClass', 'Node', 'PriorityClass', 'RuntimeClass', 'IngressClass', 'CSIDriver',
  'MutatingWebhookConfiguration', 'ValidatingWebhookConfiguration', 'APIService',
  'ValidatingAdmissionPolicy', 'ValidatingAdmissionPolicyBinding',
]);

class KubeError extends Error {}

export interface RunOptions { stdin?: string; timeoutMs?: number }
export type Kubectl = (args: string[], options?: RunOptions) => Promise<string>;

export interface KubeSettings {
  /** Flags put in front of every call: --kubeconfig=..., --context=... */
  globalArgs: string[];
  defaultNamespace: string;
  allowClusterScoped: boolean;
}

function printable(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 32 || (code >= 127 && code <= 159) ||
        code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff)) return false;
  }
  return true;
}

/**
 * Read the settings. A bad KUBE_NAMESPACE or KUBE_CONTEXT throws (the server
 * refuses to start). The `--flag=value` form keeps a value from ever being
 * read as a separate flag. A KUBECONFIG list (several files) is left to
 * kubectl in the environment, since --kubeconfig takes one file.
 */
export function readSettings(env: Record<string, string | undefined> = process.env): KubeSettings {
  const globalArgs: string[] = [];
  const kubeconfig = env.KUBECONFIG?.trim();
  if (kubeconfig && !kubeconfig.includes(path.delimiter)) {
    if (!printable(kubeconfig)) throw new Error('KUBECONFIG is not a usable path.');
    globalArgs.push('--kubeconfig=' + kubeconfig);
  }
  const context = env.KUBE_CONTEXT?.trim();
  if (context) {
    if (context.length > 253 || context.startsWith('-') || !printable(context)) {
      throw new Error('KUBE_CONTEXT is not a usable context name.');
    }
    globalArgs.push('--context=' + context);
  }
  const ns = env.KUBE_NAMESPACE?.trim() || 'default';
  if (!isDnsLabel(ns)) throw new Error('KUBE_NAMESPACE is not a valid namespace.');
  return { globalArgs, defaultNamespace: ns, allowClusterScoped: env.KUBE_ALLOW_CLUSTER_SCOPED?.trim() === '1' };
}

/** Run kubectl: no shell, an argument array, a timeout and an output cap. */
export function createKubectl(
  env: Record<string, string | undefined> = process.env,
  globalArgs: string[] = [],
  defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = MAX_OUTPUT_BYTES,
  bin = 'kubectl',
): Kubectl {
  return (args, options = {}) => new Promise<string>((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    const child = execFile(bin, [...globalArgs, ...args], {
      env: env as NodeJS.ProcessEnv,
      shell: false,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: maxBytes,
      windowsHide: true,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (!error) {
        resolve(stdout);
        return;
      }
      const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: unknown };
      if (e.code === 'ENOENT') {
        reject(new KubeError('kubectl was not found on PATH.'));
      } else if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        reject(new KubeError('kubectl output was too large.'));
      } else if (e.killed || e.signal) {
        reject(new KubeError('kubectl did not finish within ' + Math.round(timeoutMs / 1000) + ' seconds.'));
      } else {
        const detail = String(stderr ?? '').trim();
        const head = 'kubectl failed' + (typeof e.code === 'number' ? ' (exit ' + e.code + ')' : '') + '.';
        reject(new KubeError(detail ? head + NL + asUntrustedData('kubectl error', capSize(detail, 2000)) : head));
      }
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(options.stdin ?? '');
  });
}

function failure(error: unknown): ToolResult {
  return errorResult(error instanceof KubeError ? error.message : 'The kubectl call failed.');
}

function parseJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new KubeError('kubectl returned output that is not JSON.');
  }
}

function str(value: unknown, max = 300): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Keep the newest end of a log: the last lines are the ones that explain a crash. */
export function keepTail(text: string, maxBytes = MAX_LOG_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let tail = text.slice(-maxBytes);
  while (Buffer.byteLength(tail, 'utf8') > maxBytes) tail = tail.slice(32);
  const firstBreak = tail.indexOf(NL);
  if (firstBreak >= 0 && firstBreak < tail.length - 1) tail = tail.slice(firstBreak + 1);
  return '... earlier lines cut: the log was ' + Buffer.byteLength(text, 'utf8') + ' bytes; ask for a smaller tail.' + NL + tail;
}

const QUANTITY = new RegExp('^([0-9]+(?:[.][0-9]+)?)([a-zA-Z]*)$');
const SUFFIX: Readonly<Record<string, number>> = {
  '': 1, m: 0.001, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
  Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5, Ei: 1024 ** 6,
};

/** A Kubernetes quantity ("512Mi", "1.5", "250m") as a plain number; undefined for forms not handled. */
export function parseQuantity(value: string): number | undefined {
  const match = QUANTITY.exec(value.trim());
  if (!match) return undefined;
  const factor = SUFFIX[match[2]!];
  if (factor === undefined) return undefined;
  return Number(match[1]) * factor;
}

/** Raise a limit by a percentage: memory in whole Mi, cpu in whole millicores, both rounded up. */
export function raiseLimit(resource: 'memory' | 'cpu', current: string, percent: number): string | undefined {
  const amount = parseQuantity(current);
  if (amount === undefined || amount <= 0) return undefined;
  const raised = amount * (1 + percent / 100);
  return resource === 'memory'
    ? Math.ceil(raised / 1024 ** 2 - 1e-9) + 'Mi'
    : Math.ceil(raised * 1000 - 1e-9) + 'm';
}

const SELECTOR_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/-=!,() ';

/** A label selector such as `app=web,tier!=db` or `env in (prod)`. */
function isSelector(value: string): boolean {
  if (value.startsWith('-')) return false;
  for (const char of value) if (!SELECTOR_CHARS.includes(char)) return false;
  return true;
}

const objectName = z.string().min(1).max(253).refine(isDnsSubdomain);
const namespace = z.string().min(1).max(63).refine(isDnsLabel).optional();
const containerName = z.string().min(1).max(63).refine(isDnsLabel);

const listPodsSchema = z.object({
  namespace,
  selector: z.string().min(1).max(200).refine(isSelector).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
const describeSchema = z.object({ kind: z.enum(['pod', 'deployment', 'service']), name: objectName, namespace });
const logsSchema = z.object({
  pod: objectName,
  namespace,
  container: containerName.optional(),
  tail: z.number().int().min(1).max(2000).default(200),
  previous: z.boolean().default(false),
});
const eventsSchema = z.object({
  namespace,
  name: objectName.optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
const rolloutSchema = z.object({
  deployment: objectName,
  namespace,
  timeout_seconds: z.number().int().min(1).max(25).default(20),
});
const scaleSchema = z.object({ deployment: objectName, namespace, replicas: z.number().int().min(0).max(100) });
const restartSchema = z.object({ deployment: objectName, namespace });
const patchLimitsSchema = z.object({
  deployment: objectName,
  container: containerName,
  namespace,
  memory_percent: z.number().int().min(1).max(100).optional(),
  cpu_percent: z.number().int().min(1).max(100).optional(),
});
const applySchema = z.object({ manifest: z.string().min(1).max(MAX_MANIFEST_BYTES), namespace });
const deletePodSchema = z.object({ pod: objectName, namespace });
const getDeploymentSchema = z.object({ deployment: objectName, namespace });
const rolloutNameSchema = z.object({ rollout: objectName, namespace });
const emptySchema = z.object({});

const NAME_RULE = 'names are Kubernetes object names (lowercase letters, digits, - and ., at most 253) and namespaces at most 63 without dots';

interface Pod {
  metadata?: { name?: unknown };
  spec?: { nodeName?: unknown };
  status?: { phase?: unknown; reason?: unknown; startTime?: unknown; containerStatuses?: unknown };
}

interface ContainerStatus {
  name?: unknown; ready?: unknown; restartCount?: unknown;
  state?: { waiting?: { reason?: unknown }; running?: unknown; terminated?: { reason?: unknown } };
  lastState?: { terminated?: { reason?: unknown; exitCode?: unknown; finishedAt?: unknown } };
}

function podSummary(pod: Pod): Record<string, unknown> {
  const statuses = (Array.isArray(pod.status?.containerStatuses) ? pod.status!.containerStatuses : []) as ContainerStatus[];
  return {
    name: str(pod.metadata?.name, 253),
    phase: str(pod.status?.phase, 20),
    reason: str(pod.status?.reason, 100),
    node: str(pod.spec?.nodeName, 253),
    started: str(pod.status?.startTime, 40),
    ready: statuses.filter((c) => c.ready === true).length + '/' + statuses.length,
    restarts: statuses.reduce((sum, c) => sum + (num(c.restartCount) ?? 0), 0),
    containers: statuses.map((c) => ({
      name: str(c.name, 63),
      ready: c.ready === true,
      restarts: num(c.restartCount) ?? 0,
      state: c.state ? Object.keys(c.state)[0] : undefined,
      waitingReason: str(c.state?.waiting?.reason, 100),
      lastTerminationReason: str(c.lastState?.terminated?.reason, 100),
      lastExitCode: num(c.lastState?.terminated?.exitCode),
    })),
  };
}

interface KubeEvent {
  type?: unknown; reason?: unknown; message?: unknown; count?: unknown;
  eventTime?: unknown; lastTimestamp?: unknown; firstTimestamp?: unknown;
  series?: { count?: unknown; lastObservedTime?: unknown };
  metadata?: { creationTimestamp?: unknown };
  involvedObject?: { kind?: unknown; name?: unknown };
}

function eventTime(e: KubeEvent): string | undefined {
  return str(e.series?.lastObservedTime, 40) ?? str(e.lastTimestamp, 40) ?? str(e.eventTime, 40) ??
    str(e.firstTimestamp, 40) ?? str(e.metadata?.creationTimestamp, 40);
}

interface KubeObject {
  apiVersion?: unknown; kind?: unknown; items?: unknown;
  metadata?: { name?: unknown; namespace?: unknown; generation?: unknown; resourceVersion?: unknown };
}

function objectSummary(o: KubeObject): Record<string, unknown> {
  return {
    apiVersion: str(o.apiVersion, 100),
    kind: str(o.kind, 100),
    name: str(o.metadata?.name, 253),
    namespace: str(o.metadata?.namespace, 63),
    generation: num(o.metadata?.generation),
  };
}

/** kubectl -o json gives one object, or a List for several documents; exactly one is accepted. */
function singleObject(output: KubeObject): KubeObject {
  if (output.kind === 'List') {
    const items = Array.isArray(output.items) ? output.items as KubeObject[] : [];
    if (items.length !== 1) throw new KubeError('k8s_apply takes exactly one object; the manifest has ' + items.length + '.');
    return items[0]!;
  }
  return output;
}

export function registerKubernetesTools(server: McpServer, kubectl: Kubectl, settings: KubeSettings, totalTimeoutMs = DEFAULT_TIMEOUT_MS): void {
  const registerTool = server.registerTool.bind(server) as unknown as RegisterTool;
  const tool = (
    name: string,
    title: string,
    description: string,
    shape: Record<string, unknown>,
    handler: (raw: never) => Promise<ToolResult>,
  ): void => {
    const risk = TOOL_RISKS[name]!;
    registerTool(name, {
      title,
      description: riskLabel(risk) + description,
      inputSchema: shape,
      annotations: { ...riskAnnotations(risk) },
    }, handler);
  };
  const ns = (value: string | undefined): string => value ?? settings.defaultNamespace;
  /** One time budget for every kubectl run in a tool call. */
  const budget = () => {
    const started = Date.now();
    return (): number => {
      const left = totalTimeoutMs - (Date.now() - started);
      if (left < 500) throw new KubeError('kubectl did not finish within ' + Math.round(totalTimeoutMs / 1000) + ' seconds.');
      return left;
    };
  };

  tool(
    'k8s_list_pods',
    'List Kubernetes pods',
    'Pods in a namespace with phase, ready containers, restarts, waiting reason and last termination reason (default 100, max 200).',
    listPodsSchema.shape,
    async (raw) => {
      const parsed = listPodsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '; selector is a label selector (letters, digits, . _ / - = ! , ( ) and spaces); limit 1-200.');
      const { namespace: n, selector, limit } = parsed.data;
      try {
        const out = await kubectl(['get', 'pods', '--namespace=' + ns(n), '--output=json',
          ...(selector ? ['--selector=' + selector] : [])]);
        const pods = (parseJson<{ items?: unknown }>(out).items ?? []) as Pod[];
        const list = Array.isArray(pods) ? pods : [];
        return dataResult('kubernetes pods', {
          namespace: ns(n),
          total: list.length,
          ...(list.length > limit ? { shown: limit } : {}),
          pods: list.slice(0, limit).map(podSummary),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'k8s_describe',
    'Describe a Kubernetes object',
    'kubectl describe for one pod, deployment or service, including its recent events.',
    describeSchema.shape,
    async (raw) => {
      const parsed = describeSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: kind is pod, deployment or service; ' + NAME_RULE + '.');
      const { kind, name, namespace: n } = parsed.data;
      try {
        const out = await kubectl(['describe', kind, '--namespace=' + ns(n), '--', name]);
        return dataResult('kubernetes describe ' + kind, out);
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'k8s_logs',
    'Kubernetes pod logs',
    'The last lines of a pod log (default 200, max 2000), optionally one container, or the previous (crashed) container.',
    logsSchema.shape,
    async (raw) => {
      const parsed = logsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '; tail 1-2000.');
      const { pod, namespace: n, container, tail, previous } = parsed.data;
      try {
        const out = await kubectl(['logs', '--namespace=' + ns(n), '--tail=' + tail,
          ...(previous ? ['--previous'] : []),
          ...(container ? ['--container=' + container] : []),
          '--', pod]);
        return dataResult('kubernetes logs ' + pod, keepTail(out));
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'k8s_events',
    'Kubernetes events',
    'Recent events in a namespace, newest first, optionally for one object by name (default 50, max 200).',
    eventsSchema.shape,
    async (raw) => {
      const parsed = eventsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '; limit 1-200.');
      const { namespace: n, name, limit } = parsed.data;
      try {
        const out = await kubectl(['get', 'events', '--namespace=' + ns(n), '--output=json',
          ...(name ? ['--field-selector=involvedObject.name=' + name] : [])]);
        const items = parseJson<{ items?: unknown }>(out).items;
        const events = (Array.isArray(items) ? items : []) as KubeEvent[];
        const sorted = [...events].sort((a, b) => (Date.parse(eventTime(b) ?? '') || 0) - (Date.parse(eventTime(a) ?? '') || 0));
        return dataResult('kubernetes events', {
          namespace: ns(n),
          total: events.length,
          events: sorted.slice(0, limit).map((e) => ({
            time: eventTime(e),
            type: str(e.type, 20),
            reason: str(e.reason, 100),
            object: [str(e.involvedObject?.kind, 100), str(e.involvedObject?.name, 253)].filter(Boolean).join('/'),
            count: num(e.series?.count) ?? num(e.count),
            message: str(e.message, 500),
          })),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'k8s_rollout_status',
    'Kubernetes rollout status',
    'Wait up to timeout_seconds (default 20, max 25) for a deployment rollout and report where it stands.',
    rolloutSchema.shape,
    async (raw) => {
      const parsed = rolloutSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '; timeout_seconds 1-25.');
      const { deployment, namespace: n, timeout_seconds } = parsed.data;
      try {
        const out = await kubectl(['rollout', 'status', '--namespace=' + ns(n), '--timeout=' + timeout_seconds + 's',
          '--', 'deployment/' + deployment], { timeoutMs: timeout_seconds * 1000 + 5000 });
        return dataResult('kubernetes rollout status', out);
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'k8s_scale',
    'Scale a Kubernetes deployment',
    'Set a deployment to 0-100 replicas. Requires approval.',
    scaleSchema.shape,
    async (raw) => {
      const parsed = scaleSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '; replicas 0-100.');
      const { deployment, namespace: n, replicas } = parsed.data;
      try {
        const out = await kubectl(['scale', '--namespace=' + ns(n), '--replicas=' + replicas, '--', 'deployment/' + deployment]);
        return dataResult('kubernetes scale', { deployment, namespace: ns(n), replicas, kubectl: out.trim() });
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'k8s_restart',
    'Restart a Kubernetes deployment',
    'A rolling restart (kubectl rollout restart): pods are replaced a few at a time. Requires approval.',
    restartSchema.shape,
    async (raw) => {
      const parsed = restartSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '.');
      const { deployment, namespace: n } = parsed.data;
      try {
        const out = await kubectl(['rollout', 'restart', '--namespace=' + ns(n), '--', 'deployment/' + deployment]);
        return dataResult('kubernetes restart', { deployment, namespace: ns(n), kubectl: out.trim() });
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'k8s_patch_limits',
    'Raise container limits',
    'Raise the memory and/or cpu limit of one container in a deployment by 1-100 percent of its current limit. ' +
      'The deployment rolls out new pods. Requires approval.',
    patchLimitsSchema.shape,
    async (raw) => {
      const parsed = patchLimitsSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '; memory_percent and cpu_percent 1-100.');
      const { deployment, container, namespace: n, memory_percent, cpu_percent } = parsed.data;
      if (memory_percent === undefined && cpu_percent === undefined) return errorResult('Give memory_percent, cpu_percent or both.');
      const left = budget();
      try {
        const out = await kubectl(['get', 'deployment', '--namespace=' + ns(n), '--output=json', '--', deployment], { timeoutMs: left() });
        const dep = parseJson<{ spec?: { template?: { spec?: { containers?: unknown } } } }>(out);
        const containers = dep.spec?.template?.spec?.containers;
        const found = (Array.isArray(containers) ? containers : []).find((c) => (c as { name?: unknown })?.name === container) as
          { resources?: { limits?: Record<string, unknown> } } | undefined;
        if (!found) return errorResult('The deployment has no container named ' + container + '.');
        const limits = found.resources?.limits ?? {};
        const changes: Record<string, { from: string; to: string }> = {};
        for (const [resource, percent] of [['memory', memory_percent], ['cpu', cpu_percent]] as const) {
          if (percent === undefined) continue;
          const current = typeof limits[resource] === 'string' ? limits[resource] as string : typeof limits[resource] === 'number' ? String(limits[resource]) : '';
          if (!current) return errorResult('Container ' + container + ' has no ' + resource + ' limit to raise; set one in its manifest first.');
          const raised = raiseLimit(resource, current, percent);
          if (!raised) return errorResult('Could not read the current ' + resource + ' limit (' + current.slice(0, 40) + ').');
          changes[resource] = { from: current, to: raised };
        }
        const newLimits = Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v.to]));
        const patch = { spec: { template: { spec: { containers: [{ name: container, resources: { limits: newLimits } }] } } } };
        await kubectl(['patch', 'deployment', '--namespace=' + ns(n), '--type=strategic', '--patch=' + JSON.stringify(patch),
          '--', deployment], { timeoutMs: left() });
        return dataResult('kubernetes limits raised', { deployment, namespace: ns(n), container, limits: changes });
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'k8s_apply',
    'Apply a Kubernetes manifest',
    'Apply one object (YAML or JSON). A server-side dry run goes first and is in the result; cluster-scoped kinds ' +
      '(Namespace, ClusterRole, CRDs and the like) are refused unless the operator allows them. Requires approval.',
    applySchema.shape,
    async (raw) => {
      const parsed = applySchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: manifest is 1-' + MAX_MANIFEST_BYTES + ' characters; ' + NAME_RULE + '.');
      const { manifest, namespace: n } = parsed.data;
      const left = budget();
      try {
        // The manifest goes on stdin; nothing in it ever becomes an argument.
        const base = ['apply', '--namespace=' + ns(n), '--output=json', '--filename=-'];
        const dry = singleObject(parseJson<KubeObject>(await kubectl([...base, '--dry-run=server'], { stdin: manifest, timeoutMs: left() })));
        const dryRun = objectSummary(dry);
        if (!settings.allowClusterScoped) {
          if (typeof dry.kind === 'string' && CLUSTER_SCOPED_KINDS.has(dry.kind)) {
            return errorResult('Refused: ' + dry.kind + ' is cluster-scoped. Set KUBE_ALLOW_CLUSTER_SCOPED=1 for the server to allow it.');
          }
          if (!dry.metadata?.namespace) {
            return errorResult('Refused: the dry run shows a cluster-scoped object (no namespace). Set KUBE_ALLOW_CLUSTER_SCOPED=1 for the server to allow it.');
          }
        }
        const applied = singleObject(parseJson<KubeObject>(await kubectl(base, { stdin: manifest, timeoutMs: left() })));
        return dataResult('kubernetes apply', { dryRun, applied: objectSummary(applied) });
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'k8s_delete_pod',
    'Delete a Kubernetes pod',
    'Delete one pod; its controller (a deployment, for example) normally starts a replacement. Requires approval.',
    deletePodSchema.shape,
    async (raw) => {
      const parsed = deletePodSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '.');
      const { pod, namespace: n } = parsed.data;
      try {
        const out = await kubectl(['delete', 'pod', '--namespace=' + ns(n), '--wait=false', '--', pod]);
        return dataResult('kubernetes pod deleted', { pod, namespace: ns(n), kubectl: out.trim() });
      } catch (error) {
        return failure(error);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Part 2, feature 89: the canary helper's reads and steps.
  // -------------------------------------------------------------------------

  tool(
    'k8s_get_deployment',
    'Read a Kubernetes deployment',
    'Replicas (wanted, ready, available), the pod labels and the image of one deployment.',
    getDeploymentSchema.shape,
    async (raw) => {
      const parsed = getDeploymentSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '.');
      const { deployment, namespace: n } = parsed.data;
      try {
        const out = await kubectl(['get', 'deployment', '--namespace=' + ns(n), '--output=json', '--', deployment]);
        const dep = parseJson<{
          spec?: { replicas?: unknown; template?: { metadata?: { labels?: unknown }; spec?: { containers?: unknown } } };
          status?: { readyReplicas?: unknown; availableReplicas?: unknown; updatedReplicas?: unknown };
        }>(out);
        const labels = dep.spec?.template?.metadata?.labels;
        const containers = Array.isArray(dep.spec?.template?.spec?.containers) ? dep.spec!.template!.spec!.containers as unknown[] : [];
        return dataResult('kubernetes deployment', {
          deployment,
          namespace: ns(n),
          replicas: num(dep.spec?.replicas) ?? 0,
          ready: num(dep.status?.readyReplicas) ?? 0,
          available: num(dep.status?.availableReplicas) ?? 0,
          labels: labels && typeof labels === 'object' ? Object.fromEntries(Object.entries(labels as Record<string, unknown>).slice(0, 30).filter((e): e is [string, string] => typeof e[1] === 'string')) : {},
          images: containers.slice(0, 10).map((c) => str((c as { image?: unknown }).image, 300)).filter((i) => i !== undefined),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'k8s_argo_rollouts_available',
    'Is Argo Rollouts installed',
    'Whether the cluster has the Argo Rollouts CRD (rollouts.argoproj.io).',
    emptySchema.shape,
    async () => {
      try {
        await kubectl(['get', 'crd', '--output=name', '--', 'rollouts.argoproj.io']);
        return dataResult('kubernetes argo rollouts', { available: true });
      } catch (error) {
        // A missing CRD is an answer, not an error: kubectl exits non-zero with NotFound.
        if (error instanceof KubeError && !error.message.includes('not found on PATH') && !error.message.includes('did not finish')) {
          return dataResult('kubernetes argo rollouts', { available: false });
        }
        return failure(error);
      }
    },
  );

  tool(
    'k8s_argo_rollout_status',
    'Argo Rollout status',
    'Phase, current step, canary weight and whether one Argo Rollout is paused.',
    rolloutNameSchema.shape,
    async (raw) => {
      const parsed = rolloutNameSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '.');
      const { rollout, namespace: n } = parsed.data;
      try {
        const out = await kubectl(['get', 'rollouts.argoproj.io', '--namespace=' + ns(n), '--output=json', '--', rollout]);
        const r = parseJson<{
          spec?: { paused?: unknown; strategy?: { canary?: { steps?: unknown } } };
          status?: { phase?: unknown; currentStepIndex?: unknown; canary?: { weights?: { canary?: { weight?: unknown } } }; pauseConditions?: unknown; message?: unknown };
        }>(out);
        const steps = Array.isArray(r.spec?.strategy?.canary?.steps) ? (r.spec!.strategy!.canary!.steps as unknown[]) : [];
        return dataResult('kubernetes argo rollout', {
          rollout,
          namespace: ns(n),
          phase: str(r.status?.phase, 40),
          step: num(r.status?.currentStepIndex),
          steps: steps.length,
          weight: num(r.status?.canary?.weights?.canary?.weight),
          paused: r.spec?.paused === true || (Array.isArray(r.status?.pauseConditions) && (r.status!.pauseConditions as unknown[]).length > 0),
          message: str(r.status?.message, 300),
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  // The three patches are the ones the kubectl argo rollouts plugin sends
  // (promote, promote --full, abort), through the status subresource.
  const rolloutPatch = async (rollout: string, n: string | undefined, patch: object, subresource: boolean): Promise<string> =>
    kubectl(['patch', 'rollouts.argoproj.io', '--namespace=' + ns(n), '--type=merge', '--patch=' + JSON.stringify(patch),
      ...(subresource ? ['--subresource=status'] : []), '--', rollout]);

  tool(
    'k8s_argo_promote',
    'Promote an Argo Rollout one step',
    'Resume a paused canary Rollout so it moves to its next step. Requires approval.',
    rolloutNameSchema.shape,
    async (raw) => {
      const parsed = rolloutNameSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '.');
      const { rollout, namespace: n } = parsed.data;
      try {
        await rolloutPatch(rollout, n, { status: { pauseConditions: null } }, true);
        await rolloutPatch(rollout, n, { spec: { paused: false } }, false);
        return dataResult('kubernetes argo rollout promoted', { rollout, namespace: ns(n), promoted: 'step' });
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'k8s_argo_promote_full',
    'Promote an Argo Rollout fully',
    'Skip the remaining steps and send all traffic to the new version. Destructive: approve it in the Vigyl app.',
    rolloutNameSchema.shape,
    async (raw) => {
      const parsed = rolloutNameSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '.');
      const { rollout, namespace: n } = parsed.data;
      try {
        await rolloutPatch(rollout, n, { status: { promoteFull: true } }, true);
        return dataResult('kubernetes argo rollout promoted', { rollout, namespace: ns(n), promoted: 'full' });
      } catch (error) {
        return failure(error);
      }
    },
  );

  tool(
    'k8s_argo_abort',
    'Abort an Argo Rollout',
    'Abort a canary: traffic goes back to the stable version. Requires approval.',
    rolloutNameSchema.shape,
    async (raw) => {
      const parsed = rolloutNameSchema.safeParse(raw);
      if (!parsed.success) return errorResult('Invalid request: ' + NAME_RULE + '.');
      const { rollout, namespace: n } = parsed.data;
      try {
        await rolloutPatch(rollout, n, { status: { abort: true } }, true);
        return dataResult('kubernetes argo rollout aborted', { rollout, namespace: ns(n), aborted: true });
      } catch (error) {
        return failure(error);
      }
    },
  );
}

async function main(): Promise<void> {
  const settings = readSettings();
  const kubectl = createKubectl(process.env, settings.globalArgs);
  const server = new McpServer({ name: SERVER_NAME, version: VERSION });
  registerKubernetesTools(server, kubectl, settings);

  await server.connect(new StdioServerTransport());
  process.stderr.write(SERVER_NAME + ' ready' + NL);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    // Only our own startup messages; they name variables, never their values.
    const message = error instanceof Error && error.message.startsWith('KUBE') ? error.message : 'Kubernetes startup failed.';
    process.stderr.write(SERVER_NAME + ' failed to start: ' + message + NL);
    process.exit(1);
  });
}
