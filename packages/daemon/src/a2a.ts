/**
 * Agent2Agent (A2A) protocol 1.0: the shapes Vigyl uses and the agent card it
 * publishes (part 3, features 129-130). docs/A2A-STATUS.md records what the
 * spec says and where; this file implements only what it defines.
 *
 *   - Card at /.well-known/agent-card.json (spec section 14.3), only when
 *     a2a.enabled and a2a.public_url are set. Nothing about the host is in it
 *     beyond that URL.
 *   - JSON-RPC 2.0 binding, PascalCase methods (SendMessage, GetTask,
 *     CancelTask), ProtoJSON enum strings (TASK_STATE_INPUT_REQUIRED, ROLE_USER).
 *   - Auth: one httpAuthSecurityScheme, Bearer, which is a Vigyl API key.
 *
 * Two Vigyl conventions ride in the spec's free-form metadata, namespaced so
 * they cannot be mistaken for A2A fields: "vigyl.delegation" on an outgoing
 * message (the contract, feature 134) and "vigyl.costUsd" / "vigyl.skillId"
 * a peer may report back. A2A 1.0 defines neither cost nor which skill ran.
 */
import { randomBytes } from 'crypto';

/** The one protocol version spoken, as the A2A-Version header and AgentInterface carry it. */
export const A2A_PROTOCOL_VERSION = '1.0';
export const A2A_VERSION_HEADER = 'a2a-version';
export const WELL_KNOWN_AGENT_CARD_PATH = '/.well-known/agent-card.json';
/** Where the JSON-RPC interface lives on the API listener. */
export const A2A_RPC_PATH = '/a2a';
export const A2A_JSONRPC_BINDING = 'JSONRPC';
/** The name of the one security scheme on Vigyl's card. */
export const A2A_SECURITY_SCHEME = 'vigylApiKey';

/** JSON-RPC 2.0 codes, then the A2A ones (spec, JSON-RPC binding). */
export const JSONRPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  taskNotFound: -32001,
  taskNotCancelable: -32002,
  unsupportedOperation: -32004,
  contentTypeNotSupported: -32005,
  versionNotSupported: -32009,
} as const;

export const TASK_STATES = [
  'TASK_STATE_SUBMITTED',
  'TASK_STATE_WORKING',
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_REJECTED',
  'TASK_STATE_AUTH_REQUIRED',
] as const;
export type TaskState = (typeof TASK_STATES)[number];

/** States after which a task never changes again. */
export const TERMINAL_TASK_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
]);

/** States where the task stops and waits for something outside it. */
export const INTERRUPTED_TASK_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_AUTH_REQUIRED',
]);

export function isTaskState(value: unknown): value is TaskState {
  return typeof value === 'string' && (TASK_STATES as readonly string[]).includes(value);
}

/** A Part: exactly one of text, raw, url or data. */
export interface A2aPart {
  text?: string;
  raw?: string;
  url?: string;
  data?: unknown;
  mediaType?: string;
  filename?: string;
  metadata?: Record<string, unknown>;
}

export interface A2aMessage {
  messageId: string;
  contextId?: string;
  taskId?: string;
  role: 'ROLE_USER' | 'ROLE_AGENT';
  parts: A2aPart[];
  metadata?: Record<string, unknown>;
}

export interface A2aTaskStatus {
  state: TaskState;
  message?: A2aMessage;
  timestamp?: string;
}

export interface A2aArtifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: A2aPart[];
  metadata?: Record<string, unknown>;
}

export interface A2aTask {
  id: string;
  contextId?: string;
  status: A2aTaskStatus;
  artifacts?: A2aArtifact[];
  history?: A2aMessage[];
  metadata?: Record<string, unknown>;
}

export interface A2aSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
}

export interface A2aInterface {
  url: string;
  protocolBinding: string;
  protocolVersion: string;
}

export interface A2aHttpAuthScheme {
  httpAuthSecurityScheme: { scheme: string; bearerFormat?: string; description?: string };
}

export interface AgentCard {
  name: string;
  description: string;
  supportedInterfaces: A2aInterface[];
  version: string;
  capabilities: { streaming?: boolean; pushNotifications?: boolean; extendedAgentCard?: boolean };
  securitySchemes?: Record<string, unknown>;
  securityRequirements?: Array<{ schemes: Record<string, { list: string[] }> }>;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: A2aSkill[];
}

/**
 * Vigyl's skills as a card lists them. Every one is a request through the
 * same path as POST /v1/commands, so the same approvals apply.
 */
export const VIGYL_A2A_SKILLS: readonly A2aSkill[] = [
  {
    id: 'status',
    name: 'Status',
    description: 'Version, uptime, plan, whether Vigyl is busy and how many approvals are waiting. Send the text "status". Needs status:read.',
    tags: ['status', 'health'],
    examples: ['status'],
    outputModes: ['application/json'],
  },
  {
    id: 'run-request',
    name: 'Run a request',
    description:
      'A plain-English request about this server, run like any other Vigyl request. Anything that writes or is destructive waits for ' +
      "the machine owner's approval (the task goes to TASK_STATE_INPUT_REQUIRED); a remote agent can never approve. Needs commands:run.",
    tags: ['operations', 'commands'],
    examples: ['check disk usage', 'show the last 50 lines of the nginx error log'],
  },
  {
    id: 'runbooks',
    name: 'Runbooks',
    description: 'List or run the operator\'s runbooks. Read steps run; every write or destructive step asks the machine owner. Needs commands:run.',
    tags: ['runbooks'],
    examples: ['/runbook list', '/runbook run disk-almost-full'],
  },
  {
    id: 'investigate',
    name: 'Investigate',
    description: 'A read-only investigation of an alert or symptom: it can look, never change. Needs commands:run.',
    tags: ['investigate', 'read-only'],
    examples: ['/investigate api latency is high'],
  },
];

export interface CardOptions {
  /** a2a.public_url: https, no path beyond what the operator wrote. */
  publicUrl: string;
  version: string;
  name?: string;
  description?: string;
}

/** The operator's public URL without a trailing slash, or undefined unless it is https with no query or fragment. */
export function normalisePublicUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined;
  const text = url.origin + url.pathname;
  return text.endsWith('/') ? text.slice(0, -1) : text;
}

/** The public card. Built from configuration only: no paths, hosts, versions of tools or keys. */
export function buildAgentCard(options: CardOptions): AgentCard {
  const base = normalisePublicUrl(options.publicUrl);
  if (base === undefined) throw new Error('a2a.public_url must be an https URL with no query, fragment or credentials');
  return {
    name: options.name ?? 'Vigyl',
    description: options.description ?? 'Vigyl, an operations agent for one server. Every change it makes waits for its owner\'s approval.',
    supportedInterfaces: [{ url: base + A2A_RPC_PATH, protocolBinding: A2A_JSONRPC_BINDING, protocolVersion: A2A_PROTOCOL_VERSION }],
    version: options.version,
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    securitySchemes: {
      [A2A_SECURITY_SCHEME]: {
        httpAuthSecurityScheme: {
          scheme: 'Bearer',
          description: 'A Vigyl API key with the a2a:call scope (vigyl api-key create). It can never approve anything.',
        },
      },
    },
    securityRequirements: [{ schemes: { [A2A_SECURITY_SCHEME]: { list: [] } } }],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: VIGYL_A2A_SKILLS.map((skill) => ({ ...skill, tags: [...skill.tags], ...(skill.examples ? { examples: [...skill.examples] } : {}) })),
  };
}

export function newMessageId(): string {
  return 'msg_' + randomBytes(12).toString('base64url');
}

export function agentText(text: string, taskId?: string, contextId?: string): A2aMessage {
  return {
    messageId: newMessageId(),
    role: 'ROLE_AGENT',
    parts: [{ text, mediaType: 'text/plain' }],
    ...(taskId === undefined ? {} : { taskId }),
    ...(contextId === undefined ? {} : { contextId }),
  };
}

export type PartsText = { ok: true; text: string } | { ok: false; reason: 'empty' | 'not_text' };

/** The text of a message's parts. Anything but text parts is refused, never guessed at. */
export function textOfParts(parts: unknown): PartsText {
  if (!Array.isArray(parts) || parts.length === 0) return { ok: false, reason: 'empty' };
  const texts: string[] = [];
  for (const part of parts) {
    if (typeof part !== 'object' || part === null) return { ok: false, reason: 'not_text' };
    const record = part as Record<string, unknown>;
    if (typeof record['text'] !== 'string' || 'raw' in record || 'url' in record || 'data' in record) return { ok: false, reason: 'not_text' };
    texts.push(record['text']);
  }
  const text = texts.join(' ').trim();
  return text === '' ? { ok: false, reason: 'empty' } : { ok: true, text };
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export function rpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id: rpcId(id), result };
}

export function rpcError(id: unknown, error: JsonRpcError): Record<string, unknown> {
  return { jsonrpc: '2.0', id: rpcId(id), error };
}

/** A request id is echoed only when it is a string, a number or null. */
function rpcId(id: unknown): string | number | null {
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}
