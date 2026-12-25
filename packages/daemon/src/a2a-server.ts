/**
 * The A2A JSON-RPC endpoint (part 3, feature 129), served by the REST API
 * listener at POST /a2a when a2a.enabled is set. Off by default: with it off
 * the route does not exist (404), and neither does the agent card.
 *
 * A remote agent is an API key. Its task is a Vigyl request run through the
 * same path as POST /v1/commands (ApiServer.launch, owner api:<keyId>), so:
 *   - it needs the a2a:call scope to use this endpoint at all, then the scope
 *     of what it asks for (commands:run to run, status:read for status);
 *   - anything that needs approval goes to the machine owner's chats and the
 *     task shows TASK_STATE_INPUT_REQUIRED. The input it waits for is a
 *     person's, on Vigyl's side: a message sent back into that task is
 *     refused (unsupportedOperation), and "/approve" or "/deny" as a request
 *     is refused before it reaches the daemon. Even past both, hitl.ts refuses
 *     any approval claimed by an api: owner.
 *
 * Nothing here can approve: this module has no approval store, no approve()
 * and no delegate list of its own. See remoteCannotApprove in the tests.
 */
import type { AuditInput } from './audit-log';
import type { AuthenticatedKey } from './api-keys';
import {
  A2A_PROTOCOL_VERSION,
  JSONRPC_ERRORS,
  agentText,
  newMessageId,
  rpcError,
  rpcResult,
  textOfParts,
  type A2aArtifact,
  type A2aTask,
  type JsonRpcError,
  type TaskState,
} from './a2a';
import { validCommandText, MAX_COMMAND_CHARS } from './dashboard-terminal';

/** What ApiServer keeps about one request, as the A2A side may see it. */
export interface A2aJobSnapshot {
  id: string;
  contextId: string;
  /** running | approval_required | denied | expired | finished */
  state: string;
  createdAt: number;
  finishedAt?: number;
  /** The same object GET /v1/commands/<id> returns to this key (output only with commands:read). */
  view: Record<string, unknown>;
}

export interface A2aBackend {
  /** Start the request as this key and wait up to waitMs for it. 'busy' when another API request is running. */
  submit(key: AuthenticatedKey, command: string, contextId: string, waitMs: number): Promise<A2aJobSnapshot | 'busy'>;
  /** This key's job, or undefined (another key's is as unknown as a missing one). */
  find(key: AuthenticatedKey, id: string): A2aJobSnapshot | undefined;
  /** GET /v1/status's body. */
  status(): Record<string, unknown>;
  /** How long a blocking SendMessage waits before answering with the running task. */
  waitMs: number;
}

export interface A2aRpcOptions {
  backend: A2aBackend;
  audit?: (input: AuditInput) => void;
  now?: () => number;
}

/** Requests a remote agent may never make, whatever its scopes. */
const APPROVAL_WORDS = ['/approve', '/deny', '/reject', '/yes', '/no'];

export function isApprovalAttempt(text: string): boolean {
  const first = (text.trim().split(' ')[0] ?? '').toLowerCase();
  return APPROVAL_WORDS.includes(first);
}

function isStatusRequest(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return lower === 'status' || lower === '/status';
}

/** The A2A state of a Vigyl API job. */
export function taskStateOf(snapshot: Pick<A2aJobSnapshot, 'state' | 'view'>): TaskState {
  switch (snapshot.state) {
    case 'running':
      return 'TASK_STATE_WORKING';
    case 'approval_required':
      return 'TASK_STATE_INPUT_REQUIRED';
    case 'denied':
      return 'TASK_STATE_REJECTED';
    case 'expired':
      return 'TASK_STATE_FAILED';
    default:
      break;
  }
  const status = snapshot.view['status'];
  if (status === 'completed') return 'TASK_STATE_COMPLETED';
  if (status === 'tool_result') return snapshot.view['success'] === true ? 'TASK_STATE_COMPLETED' : 'TASK_STATE_FAILED';
  if (status === 'rejected' || status === 'busy') return 'TASK_STATE_REJECTED';
  return 'TASK_STATE_FAILED';
}

const WAITING_TEXT =
  "This request needs a person's approval. It has been sent to the machine owner; a remote agent cannot approve it " +
  'or answer for them. Poll GetTask for the outcome.';

/** The job as an A2A Task. The artifact carries exactly what the REST API would show this key. */
export function toA2aTask(snapshot: A2aJobSnapshot, now: () => number = Date.now): A2aTask {
  const state = taskStateOf(snapshot);
  const at = snapshot.finishedAt ?? (state === 'TASK_STATE_WORKING' || state === 'TASK_STATE_INPUT_REQUIRED' ? now() : snapshot.createdAt);
  const viewMessage = typeof snapshot.view['message'] === 'string' ? (snapshot.view['message'] as string) : undefined;
  const text = state === 'TASK_STATE_INPUT_REQUIRED' ? WAITING_TEXT : viewMessage;
  const artifacts: A2aArtifact[] = state === 'TASK_STATE_WORKING'
    ? []
    : [{ artifactId: snapshot.id + '-result', name: 'result', parts: [{ data: snapshot.view, mediaType: 'application/json' }] }];
  return {
    id: snapshot.id,
    contextId: snapshot.contextId,
    status: {
      state,
      ...(text === undefined ? {} : { message: agentText(text, snapshot.id, snapshot.contextId) }),
      timestamp: new Date(at).toISOString(),
    },
    ...(artifacts.length === 0 ? {} : { artifacts }),
  };
}

function err(code: number, message: string): JsonRpcError {
  return { code, message };
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Operations A2A 1.0 defines that Vigyl does not offer (its card says streaming and push are off). */
const UNSUPPORTED = new Set([
  'SendStreamingMessage',
  'SubscribeToTask',
  'ListTasks',
  'GetExtendedAgentCard',
  'CreateTaskPushNotificationConfig',
  'GetTaskPushNotificationConfig',
  'ListTaskPushNotificationConfigs',
  'DeleteTaskPushNotificationConfig',
]);

/** The version a request asks for: the header, else (spec) an empty value means 0.3. */
export function requestedVersion(header: string | string[] | undefined): string {
  const value = typeof header === 'string' ? header.trim() : '';
  return value === '' ? '0.3' : value;
}

export class A2aRpc {
  private readonly now: () => number;

  constructor(private readonly options: A2aRpcOptions) {
    this.now = options.now ?? Date.now;
  }

  /**
   * One JSON-RPC call, already authenticated as `key` (with a2a:call).
   * Always resolves with a JSON-RPC response object.
   */
  async handle(body: unknown, key: AuthenticatedKey, versionHeader: string | string[] | undefined): Promise<Record<string, unknown>> {
    const request = obj(body);
    if (request === undefined || request['jsonrpc'] !== '2.0' || typeof request['method'] !== 'string') {
      return rpcError(request?.['id'], err(JSONRPC_ERRORS.invalidRequest, 'Not a JSON-RPC 2.0 request.'));
    }
    const id = request['id'];
    const version = requestedVersion(versionHeader);
    if (version !== A2A_PROTOCOL_VERSION) {
      return rpcError(id, {
        code: JSONRPC_ERRORS.versionNotSupported,
        message: 'A2A version ' + version.slice(0, 16) + ' is not supported; send A2A-Version: ' + A2A_PROTOCOL_VERSION + '.',
      });
    }
    const method = request['method'];
    const params = obj(request['params']) ?? {};
    switch (method) {
      case 'SendMessage':
        return this.sendMessage(id, params, key);
      case 'GetTask':
        return this.getTask(id, params, key);
      case 'CancelTask':
        return this.cancelTask(id, params, key);
      default:
        if (UNSUPPORTED.has(method)) return rpcError(id, err(JSONRPC_ERRORS.unsupportedOperation, method + ' is not supported by this agent.'));
        return rpcError(id, err(JSONRPC_ERRORS.methodNotFound, 'Unknown method.'));
    }
  }

  private audit(key: AuthenticatedKey, target: string, outcome: AuditInput['outcome'], detail: Record<string, unknown>): void {
    try {
      this.options.audit?.({ type: 'a2a_task', actor: 'api:' + key.id, target, outcome, detail });
    } catch {
      // An audit failure must not change the answer.
    }
  }

  private async sendMessage(id: unknown, params: Record<string, unknown>, key: AuthenticatedKey): Promise<Record<string, unknown>> {
    const message = obj(params['message']);
    if (message === undefined || typeof message['messageId'] !== 'string' || message['role'] !== 'ROLE_USER') {
      return rpcError(id, err(JSONRPC_ERRORS.invalidParams, 'params.message needs a messageId and role ROLE_USER.'));
    }
    if (message['taskId'] !== undefined) {
      const existing = typeof message['taskId'] === 'string' ? this.options.backend.find(key, message['taskId']) : undefined;
      if (existing === undefined) return rpcError(id, err(JSONRPC_ERRORS.taskNotFound, 'No such task for this key.'));
      // The only input a Vigyl task ever waits for is a person's approval on Vigyl's side.
      this.audit(key, existing.id, 'denied', { event: 'follow_up_refused', state: existing.state });
      return rpcError(id, err(
        JSONRPC_ERRORS.unsupportedOperation,
        'Vigyl tasks take no follow-up messages. A task waiting for input is waiting for the machine owner; a remote agent can never approve it. Poll GetTask.',
      ));
    }
    const text = textOfParts(message['parts']);
    if (!text.ok) {
      return text.reason === 'not_text'
        ? rpcError(id, err(JSONRPC_ERRORS.contentTypeNotSupported, 'Only text parts are accepted.'))
        : rpcError(id, err(JSONRPC_ERRORS.invalidParams, 'The message has no text.'));
    }
    if (!validCommandText(text.text)) {
      return rpcError(id, err(JSONRPC_ERRORS.invalidParams, 'The request is 1 to ' + MAX_COMMAND_CHARS + ' characters on one line.'));
    }
    if (isApprovalAttempt(text.text)) {
      this.audit(key, 'approval', 'denied', { event: 'approval_refused' });
      return rpcError(id, err(JSONRPC_ERRORS.invalidParams, 'A remote agent cannot approve or deny anything. Only the machine owner can.'));
    }

    if (isStatusRequest(text.text)) {
      if (!key.scopes.includes('status:read')) return rpcError(id, err(JSONRPC_ERRORS.invalidParams, 'This key does not have status:read.'));
      return rpcResult(id, {
        message: { messageId: newMessageId(), role: 'ROLE_AGENT', parts: [{ data: this.options.backend.status(), mediaType: 'application/json' }] },
      });
    }
    if (!key.scopes.includes('commands:run')) return rpcError(id, err(JSONRPC_ERRORS.invalidParams, 'This key does not have commands:run.'));

    const configuration = obj(params['configuration']);
    const waitMs = configuration?.['returnImmediately'] === true ? 0 : this.options.backend.waitMs;
    const contextId = typeof message['contextId'] === 'string' && message['contextId'].length <= 128 ? message['contextId'] : 'ctx_' + newMessageId().slice(4);
    const snapshot = await this.options.backend.submit(key, text.text.trim(), contextId, waitMs);
    if (snapshot === 'busy') {
      return rpcError(id, err(JSONRPC_ERRORS.internal, 'Another API request is running. Try again shortly.'));
    }
    const task = toA2aTask(snapshot, this.now);
    this.audit(key, snapshot.id, task.status.state === 'TASK_STATE_INPUT_REQUIRED' ? 'pending' : 'success', {
      event: 'task_received',
      state: task.status.state,
    });
    return rpcResult(id, { task });
  }

  private getTask(id: unknown, params: Record<string, unknown>, key: AuthenticatedKey): Record<string, unknown> {
    if (!key.scopes.includes('commands:run') && !key.scopes.includes('commands:read')) {
      return rpcError(id, err(JSONRPC_ERRORS.invalidParams, 'This key does not have commands:run or commands:read.'));
    }
    const taskId = params['id'];
    const snapshot = typeof taskId === 'string' ? this.options.backend.find(key, taskId) : undefined;
    if (snapshot === undefined) return rpcError(id, err(JSONRPC_ERRORS.taskNotFound, 'No such task for this key.'));
    return rpcResult(id, toA2aTask(snapshot, this.now));
  }

  private cancelTask(id: unknown, params: Record<string, unknown>, key: AuthenticatedKey): Record<string, unknown> {
    const taskId = params['id'];
    const snapshot = typeof taskId === 'string' ? this.options.backend.find(key, taskId) : undefined;
    if (snapshot === undefined) return rpcError(id, err(JSONRPC_ERRORS.taskNotFound, 'No such task for this key.'));
    // A running command is not stopped from outside, and a waiting approval is the owner's to decline.
    return rpcError(id, err(JSONRPC_ERRORS.taskNotCancelable, 'Vigyl tasks cannot be canceled by the caller.'));
  }
}
