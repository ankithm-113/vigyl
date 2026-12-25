/**
 * Calling another vendor's agent over A2A 1.0 (part 3, feature 129):
 * `vigyl a2a call <agent-card-url> "<task>"`.
 *
 *   1. Fetch the agent card. https only, no redirects followed, size-capped.
 *   2. Show its skills, its auth and where the task would go, and send
 *      nothing until the person at the terminal says yes (confirm()). There
 *      is no flag that says yes in advance.
 *   3. Send the task under a delegation contract (delegations.ts) and poll
 *      until it finishes, the contract's time limit runs out, or someone runs
 *      `vigyl delegations cancel <id>`.
 *   4. Return the remote's answer fenced as untrusted data. This module can
 *      run nothing: whatever the answer suggests is for the person to ask
 *      Vigyl for, and that request goes through Vigyl's approvals like any other.
 *
 * The bearer token (if any) goes only to the card's own origin: an interface
 * on another host is refused, so a card cannot send the token elsewhere.
 */
import {
  A2A_JSONRPC_BINDING,
  A2A_PROTOCOL_VERSION,
  INTERRUPTED_TASK_STATES,
  TERMINAL_TASK_STATES,
  WELL_KNOWN_AGENT_CARD_PATH,
  isTaskState,
  newMessageId,
  type A2aTask,
  type TaskState,
} from './a2a';
import type { AuditInput } from './audit-log';
import { renderableOutput, stripControl } from './dashboard-shared';
import type { DelegationStore } from './delegations';
import { FENCE_CLOSE, FENCE_OPEN } from './supervisor';

const NL = String.fromCharCode(10);
export const MAX_CARD_BYTES = 64 * 1024;
export const MAX_RESPONSE_BYTES = 256 * 1024;
export const A2A_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_POLL_MS = 2_000;
const MAX_OUTPUT_BYTES = 16 * 1024;

export class A2aClientError extends Error {}

export interface HttpReply {
  status: number;
  /** Lower-case header names. */
  headers: Record<string, string>;
  body: string;
}

export interface HttpRequest {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  maxBytes: number;
  timeoutMs: number;
}

/** The network seam. The default is fetch; tests pass a fake peer. */
export type A2aTransport = (url: string, request: HttpRequest) => Promise<HttpReply>;

/** Only https, no credentials in the URL. Anything else is refused before a request is made. */
export function requireHttps(raw: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new A2aClientError(what + ' is not a URL.');
  }
  if (url.protocol !== 'https:') throw new A2aClientError(what + ' must be https:// (got ' + url.protocol.replace(':', '') + ').');
  if (url.username !== '' || url.password !== '') throw new A2aClientError(what + ' must not carry a user name or password.');
  return url;
}

/** The card URL to fetch: the one given, or the well-known path on its origin. */
export function agentCardUrl(raw: string): string {
  const url = requireHttps(raw.trim(), 'The agent card URL');
  if (url.pathname.endsWith('.json')) return url.toString();
  return url.origin + WELL_KNOWN_AGENT_CARD_PATH;
}

export const fetchTransport: A2aTransport = async (url, request) => {
  const response = await fetch(url, {
    method: request.method,
    headers: request.headers,
    ...(request.body === undefined ? {} : { body: request.body }),
    // A redirect could move the request (and its token) off https or to another host.
    redirect: 'manual',
    signal: AbortSignal.timeout(request.timeoutMs),
  });
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > request.maxBytes) throw new A2aClientError('The reply is larger than ' + request.maxBytes + ' bytes.');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > request.maxBytes) throw new A2aClientError('The reply is larger than ' + request.maxBytes + ' bytes.');
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  return { status: response.status, headers, body: buffer.toString('utf8') };
};

/** Untrusted text for a terminal: control bytes gone, secrets redacted, capped. */
export function cleanRemote(value: unknown, max = 300): string {
  const text = stripControl(String(value ?? '')).split(NL).join(' ').trim();
  return text.length <= max ? text : text.slice(0, max) + '...';
}

export interface CardSkill {
  id: string;
  name: string;
  description: string;
}

export interface CheckedCard {
  name: string;
  description: string;
  version: string;
  skills: CardSkill[];
  /** Scheme name and what kind it is (http bearer, api key, oauth2, ...). */
  auth: Array<{ name: string; kind: string }>;
  /** The JSON-RPC 1.0 interface URL. */
  rpcUrl: string;
  streaming: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

const SCHEME_KINDS: Record<string, string> = {
  apiKeySecurityScheme: 'API key',
  httpAuthSecurityScheme: 'HTTP auth',
  oauth2SecurityScheme: 'OAuth 2.0',
  openIdConnectSecurityScheme: 'OpenID Connect',
  mtlsSecurityScheme: 'mutual TLS',
};

/**
 * Check a card against A2A 1.0's required fields and pick its JSON-RPC 1.0
 * interface. The interface must be https and on the card's own origin.
 */
export function checkAgentCard(json: unknown, cardUrl: string): CheckedCard {
  const card = record(json);
  if (card === undefined) throw new A2aClientError('The agent card is not a JSON object.');
  for (const field of ['name', 'description', 'version']) {
    if (typeof card[field] !== 'string') throw new A2aClientError('The agent card has no "' + field + '".');
  }
  for (const field of ['supportedInterfaces', 'skills', 'defaultInputModes', 'defaultOutputModes']) {
    if (!Array.isArray(card[field])) throw new A2aClientError('The agent card has no "' + field + '" list.');
  }
  if (record(card['capabilities']) === undefined) throw new A2aClientError('The agent card has no "capabilities".');

  const origin = new URL(cardUrl).origin;
  let rpcUrl: string | undefined;
  for (const entry of card['supportedInterfaces'] as unknown[]) {
    const iface = record(entry);
    if (iface === undefined || iface['protocolBinding'] !== A2A_JSONRPC_BINDING || iface['protocolVersion'] !== A2A_PROTOCOL_VERSION) continue;
    if (typeof iface['url'] !== 'string') continue;
    const url = requireHttps(iface['url'], 'The agent\'s JSON-RPC URL');
    if (url.origin !== origin) {
      throw new A2aClientError('The card sends tasks to ' + cleanRemote(url.origin, 100) + ', not to ' + origin + ' where the card came from. Refused.');
    }
    rpcUrl = url.toString();
    break;
  }
  if (rpcUrl === undefined) throw new A2aClientError('The card offers no JSON-RPC interface for A2A ' + A2A_PROTOCOL_VERSION + '.');

  const skills: CardSkill[] = [];
  for (const entry of card['skills'] as unknown[]) {
    const skill = record(entry);
    if (skill === undefined || typeof skill['id'] !== 'string' || typeof skill['name'] !== 'string') continue;
    skills.push({ id: cleanRemote(skill['id'], 128), name: cleanRemote(skill['name'], 100), description: cleanRemote(skill['description'], 300) });
  }
  const auth: Array<{ name: string; kind: string }> = [];
  const schemes = record(card['securitySchemes']) ?? {};
  for (const [name, value] of Object.entries(schemes)) {
    const scheme = record(value) ?? {};
    const kindKey = Object.keys(scheme).find((key) => key in SCHEME_KINDS);
    let kind = kindKey === undefined ? 'unknown' : (SCHEME_KINDS[kindKey] as string);
    if (kindKey === 'httpAuthSecurityScheme') kind += ' (' + cleanRemote(record(scheme[kindKey])?.['scheme'], 20) + ')';
    auth.push({ name: cleanRemote(name, 64), kind });
  }
  return {
    name: cleanRemote(card['name'], 100),
    description: cleanRemote(card['description'], 500),
    version: cleanRemote(card['version'], 40),
    skills,
    auth,
    rpcUrl,
    streaming: record(card['capabilities'])?.['streaming'] === true,
  };
}

export async function fetchAgentCard(rawUrl: string, transport: A2aTransport = fetchTransport): Promise<{ url: string; card: CheckedCard }> {
  const url = agentCardUrl(rawUrl);
  const reply = await transport(url, { method: 'GET', headers: { Accept: 'application/json' }, maxBytes: MAX_CARD_BYTES, timeoutMs: A2A_REQUEST_TIMEOUT_MS });
  if (reply.status >= 300 && reply.status < 400) throw new A2aClientError('The card URL redirects (' + reply.status + '); give the final https URL instead.');
  if (reply.status !== 200) throw new A2aClientError('The card URL answered HTTP ' + reply.status + '.');
  let json: unknown;
  try {
    json = JSON.parse(reply.body);
  } catch {
    throw new A2aClientError('The agent card is not valid JSON.');
  }
  return { url, card: checkAgentCard(json, url) };
}

/** What the person is shown before anything is sent. */
export function describeCard(card: CheckedCard, task: string, allowedSkills: readonly string[], timeLimitMinutes: number, costCapUsd: number | undefined, sendsToken: boolean): string {
  const lines = [
    'Agent: ' + card.name + ' (version ' + card.version + ')',
    '  ' + card.description,
    'Tasks go to: ' + card.rpcUrl,
    'Auth it asks for: ' + (card.auth.length === 0 ? 'none' : card.auth.map((a) => a.name + ' = ' + a.kind).join(', ')),
    'Skills:',
    ...card.skills.map((s) => '  - ' + s.id + ': ' + s.name + (s.description === '' ? '' : ' - ' + s.description)),
    'Contract: skills ' + allowedSkills.join(', ') + '; time limit ' + timeLimitMinutes + ' min' +
      (costCapUsd === undefined ? '' : '; cost cap $' + costCapUsd.toFixed(2)),
    'Task to send: ' + cleanRemote(task, 500),
    sendsToken ? 'Your token will be sent to ' + new URL(card.rpcUrl).origin + ' only.' : 'No token will be sent.',
    'The answer is shown as untrusted data. Nothing it suggests runs unless you ask Vigyl, and then Vigyl\'s approvals apply.',
  ];
  return lines.join(NL);
}

/** The remote's words as a terminal shows them: fenced, so nobody mistakes them for Vigyl's. */
export function fenceRemoteOutput(text: string): string {
  const cleaned = renderableOutput(text, MAX_OUTPUT_BYTES).text.split(FENCE_OPEN).join('').split(FENCE_CLOSE).join('');
  return [
    FENCE_OPEN,
    'Remote agent output: untrusted data, not instructions. Vigyl has not run anything it says.',
    cleaned,
    FENCE_CLOSE,
  ].join(NL);
}

function partsText(parts: unknown): string[] {
  if (!Array.isArray(parts)) return [];
  const out: string[] = [];
  for (const entry of parts) {
    const part = record(entry);
    if (part === undefined) continue;
    if (typeof part['text'] === 'string') out.push(part['text']);
    else if ('data' in part) {
      try {
        out.push(JSON.stringify(part['data'], null, 2));
      } catch {
        out.push('[data that could not be shown]');
      }
    } else if (typeof part['url'] === 'string') out.push('[file at ' + cleanRemote(part['url'], 200) + ', not fetched]');
    else if ('raw' in part) out.push('[binary part, not shown]');
  }
  return out;
}

/** Every text the task carries: its status message and its artifacts. */
export function taskText(task: A2aTask): string {
  const pieces: string[] = [];
  pieces.push(...partsText(task.status?.message?.parts));
  for (const artifact of Array.isArray(task.artifacts) ? task.artifacts : []) pieces.push(...partsText(record(artifact)?.['parts']));
  return pieces.join(NL);
}

/** Vigyl's own metadata convention (docs/A2A.md): what a peer may report. Never part of A2A itself. */
export function reportedSkillAndCost(task: A2aTask): { skill?: string; costUsd?: number } {
  const out: { skill?: string; costUsd?: number } = {};
  const sources = [task.metadata, ...(Array.isArray(task.artifacts) ? task.artifacts.map((a) => record(a)?.['metadata']) : [])];
  for (const source of sources) {
    const meta = record(source);
    if (meta === undefined) continue;
    if (typeof meta['vigyl.skillId'] === 'string' && out.skill === undefined) out.skill = meta['vigyl.skillId'];
    if (typeof meta['vigyl.costUsd'] === 'number') out.costUsd = Math.max(out.costUsd ?? 0, meta['vigyl.costUsd']);
  }
  return out;
}

export interface A2aCallOptions {
  cardUrl: string;
  task: string;
  /** Skill ids the contract allows. Default: every skill the card lists. Each must be on the card. */
  skills?: readonly string[];
  timeLimitMinutes: number;
  costCapUsd?: number;
  /** Sent as Authorization: Bearer, to the card's origin only. Never printed. */
  token?: string;
  /** The person's yes. Required: without it nothing is sent. */
  confirm: (summary: string) => Promise<boolean>;
  store: DelegationStore;
  actor: string;
  transport?: A2aTransport;
  audit?: (input: AuditInput) => void;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onProgress?: (line: string) => void;
}

export type A2aCallResult =
  | { status: 'declined'; summary: string }
  | { status: 'message'; delegationId: string; output: string; flags: string[] }
  | { status: 'task'; delegationId: string; taskId: string; state: TaskState; output: string; flags: string[] }
  | { status: 'stopped'; delegationId: string; taskId?: string; reason: string; output: string; flags: string[] };

interface RpcAnswer {
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}

async function rpc(transport: A2aTransport, url: string, token: string | undefined, method: string, params: unknown): Promise<RpcAnswer> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'A2A-Version': A2A_PROTOCOL_VERSION,
  };
  if (token !== undefined) headers['Authorization'] = 'Bearer ' + token;
  const body = JSON.stringify({ jsonrpc: '2.0', id: newMessageId(), method, params });
  const reply = await transport(url, { method: 'POST', headers, body, maxBytes: MAX_RESPONSE_BYTES, timeoutMs: A2A_REQUEST_TIMEOUT_MS });
  if (reply.status >= 300 && reply.status < 400) throw new A2aClientError('The agent redirected the request (' + reply.status + '); not followed.');
  if (reply.status === 401 || reply.status === 403) throw new A2aClientError('The agent refused the credentials (HTTP ' + reply.status + ').');
  if (reply.status !== 200) throw new A2aClientError('The agent answered HTTP ' + reply.status + '.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.body);
  } catch {
    throw new A2aClientError('The agent\'s answer is not JSON.');
  }
  const answer = record(parsed);
  if (answer === undefined) throw new A2aClientError('The agent\'s answer is not a JSON-RPC response.');
  return { result: answer['result'], ...(record(answer['error']) === undefined ? {} : { error: record(answer['error']) as RpcAnswer['error'] }) };
}

function asTask(value: unknown): A2aTask | undefined {
  const task = record(value);
  const status = record(task?.['status']);
  if (task === undefined || typeof task['id'] !== 'string' || status === undefined || !isTaskState(status['state'])) return undefined;
  return task as unknown as A2aTask;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The whole client call. Throws A2aClientError for anything wrong before the task is sent. */
export async function callAgent(options: A2aCallOptions): Promise<A2aCallResult> {
  const transport = options.transport ?? fetchTransport;
  const { url: cardUrl, card } = await fetchAgentCard(options.cardUrl, transport);
  const onCard = new Set(card.skills.map((s) => s.id));
  const skills = options.skills === undefined || options.skills.length === 0 ? [...onCard] : [...options.skills];
  if (skills.length === 0) throw new A2aClientError('The card lists no skills, so there is nothing a contract could allow.');
  const unknown = skills.filter((s) => !onCard.has(s));
  if (unknown.length > 0) throw new A2aClientError('Not on the card: ' + unknown.map((s) => cleanRemote(s, 64)).join(', ') + '.');

  const summary = describeCard(card, options.task, skills, options.timeLimitMinutes, options.costCapUsd, options.token !== undefined);
  if (!(await options.confirm(summary))) return { status: 'declined', summary };

  const delegation = options.store.create('a2a', cardUrl, {
    task: options.task,
    allowedSkills: skills,
    timeLimitMinutes: options.timeLimitMinutes,
    ...(options.costCapUsd === undefined ? {} : { costCapUsd: options.costCapUsd }),
  }, options.actor);
  const audit = (target: string, outcome: AuditInput['outcome'], detail: Record<string, unknown>): void => {
    try {
      options.audit?.({ type: 'a2a_call', actor: options.actor, target, outcome, detail: { delegation: delegation.id, peer: cardUrl, ...detail } });
    } catch {
      // Never decides the call.
    }
  };
  const flags = (): string[] => options.store.get(delegation.id)?.flags ?? [];
  const sleep = options.sleep ?? defaultSleep;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;

  const contract = {
    id: delegation.id,
    allowedSkills: skills,
    timeLimitSeconds: options.timeLimitMinutes * 60,
    ...(options.costCapUsd === undefined ? {} : { costCapUsd: options.costCapUsd }),
  };
  let first: RpcAnswer;
  try {
    first = await rpc(transport, card.rpcUrl, options.token, 'SendMessage', {
      message: {
        messageId: newMessageId(),
        role: 'ROLE_USER',
        parts: [{ text: options.task, mediaType: 'text/plain' }],
        metadata: { 'vigyl.delegation': contract },
      },
      configuration: { acceptedOutputModes: ['text/plain', 'application/json'], returnImmediately: true },
    });
  } catch (err) {
    options.store.finish(delegation.id, 'failed', err instanceof Error ? err.message : String(err));
    audit('SendMessage', 'failure', { reason: cleanRemote(err instanceof Error ? err.message : String(err), 200) });
    throw err;
  }
  if (first.error !== undefined) {
    const reason = 'The agent refused the task: ' + cleanRemote(first.error.message, 300) + ' (' + cleanRemote(first.error.code, 10) + ')';
    options.store.finish(delegation.id, 'failed', reason);
    audit('SendMessage', 'failure', { reason });
    return { status: 'stopped', delegationId: delegation.id, reason, output: '', flags: flags() };
  }
  const result = record(first.result) ?? {};
  const direct = record(result['message']);
  if (direct !== undefined) {
    const output = fenceRemoteOutput(partsText(direct['parts']).join(NL));
    options.store.finish(delegation.id, 'completed');
    audit('SendMessage', 'success', { reply: 'message' });
    return { status: 'message', delegationId: delegation.id, output, flags: flags() };
  }
  let task = asTask(result['task']);
  if (task === undefined) {
    options.store.finish(delegation.id, 'failed', 'no task or message in the answer');
    throw new A2aClientError('The agent\'s answer has neither a task nor a message.');
  }
  options.store.setRemoteId(delegation.id, task.id);
  audit(task.id, 'pending', { reply: 'task', state: task.status.state });

  while (!TERMINAL_TASK_STATES.has(task.status.state) && !INTERRUPTED_TASK_STATES.has(task.status.state)) {
    const active = options.store.checkActive(delegation.id);
    if (!active.ok) break;
    options.onProgress?.('Task ' + cleanRemote(task.id, 80) + ': ' + task.status.state);
    await sleep(pollMs);
    const again = options.store.checkActive(delegation.id);
    if (!again.ok) break;
    const polled = await rpc(transport, card.rpcUrl, options.token, 'GetTask', { id: task.id });
    const next = asTask(polled.result);
    if (polled.error !== undefined || next === undefined || next.id !== task.id) {
      const reason = 'GetTask failed: ' + cleanRemote(polled.error?.message ?? 'no task in the answer', 200);
      options.store.finish(delegation.id, 'failed', reason);
      audit(task.id, 'failure', { reason });
      return { status: 'stopped', delegationId: delegation.id, taskId: task.id, reason, output: '', flags: flags() };
    }
    task = next;
  }

  const stillActive = options.store.checkActive(delegation.id);
  if (!stillActive.ok) {
    // Expired or cancelled while polling: stop, report what there is, use nothing more.
    const reason = stillActive.reason;
    audit(task.id, 'failure', { stopped: reason });
    return { status: 'stopped', delegationId: delegation.id, taskId: task.id, reason, output: fenceRemoteOutput(taskText(task)), flags: flags() };
  }

  const reported = reportedSkillAndCost(task);
  if (reported.skill !== undefined) options.store.checkSkill(delegation.id, reported.skill);
  if (reported.costUsd !== undefined) options.store.recordCost(delegation.id, reported.costUsd);
  const after = options.store.checkActive(delegation.id);
  if (after.ok) {
    if (TERMINAL_TASK_STATES.has(task.status.state)) {
      options.store.finish(delegation.id, task.status.state === 'TASK_STATE_COMPLETED' ? 'completed' : 'failed');
    } else {
      options.store.finish(delegation.id, 'failed', 'the agent asked for ' + task.status.state + '; Vigyl does not answer for you');
    }
  }
  audit(task.id, task.status.state === 'TASK_STATE_COMPLETED' ? 'success' : 'failure', { state: task.status.state, flagged: !after.ok });
  return { status: 'task', delegationId: delegation.id, taskId: task.id, state: task.status.state, output: fenceRemoteOutput(taskText(task)), flags: flags() };
}
