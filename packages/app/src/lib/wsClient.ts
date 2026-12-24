import { EventEmitter } from 'eventemitter3';
import type { ClientMessage, ServerEvent } from '@vigylx/daemon';
import { AuthConfigError, buildAuthHeaders, makeNonce, type DeviceCredentials, type RandomBytes } from './auth';
import { validateEndpoint, type Workspace } from './storage';
import { isOnCallName } from './oncallProtocol';
import { parseBillingStatus, type BillingStatus } from './billing';
import { parseAlertFrame, type AlertEvent } from './alertsProtocol';

export type { AlertEvent } from './alertsProtocol';

export type { Workspace } from './storage';

export interface AgentState {
  supervisor: 'idle' | 'parsing' | 'routing';
  machinePeer: 'idle' | 'executing' | 'healing';
  monitor: 'idle' | 'watching' | 'classifying';
  mcpGuy: 'idle' | 'calling' | 'done';
}

export type OnCallApproval = { onCall: true; requestedBy: string } | { onCall?: never; requestedBy?: never };
type ProtocolEvent<T extends ServerEvent['type']> = T extends ServerEvent['type']
  ? ServerEvent & { type: T } & (T extends 'hitl_request' ? { payload: OnCallApproval } : unknown)
  : never;
export type AgentStateEvent = { id: 'agent_state'; type: 'agent_state'; payload: AgentState };
/** Days 19-21: a free-tier refusal, structured. Not terminal: the request's error follows. */
export type BillingLimitEvent = { id: string; type: 'billing_limit'; payload: BillingStatus & { message: string } };
export type WSEvent = ProtocolEvent<Exclude<ServerEvent['type'], 'billing_limit'>> | AgentStateEvent | BillingLimitEvent | AlertEvent;
export type TerminalEvent = ProtocolEvent<'success' | 'error' | 'hitl_request'>;

interface Events {
  event: (event: WSEvent) => void;
  hello: (event: ProtocolEvent<'hello'>) => void;
  progress: (event: ProtocolEvent<'progress'>) => void;
  hitl_request: (event: ProtocolEvent<'hitl_request'>) => void;
  success: (event: ProtocolEvent<'success'>) => void;
  error: (event: ProtocolEvent<'error'>) => void;
  agent_state: (event: AgentStateEvent) => void;
  billing_limit: (event: BillingLimitEvent) => void;
  alert: (event: AlertEvent) => void;
  connected: () => void;
  disconnected: () => void;
  unauthorized: () => void;
}

export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { code: number }) => void): void;
  addEventListener(type: 'error', listener: () => void): void;
}

export type WebSocketConstructor = new (
  url: string, protocols: undefined, options: { headers: Record<string, string> },
) => SocketLike;

export interface ClientOptions {
  getCredentials: (id: string) => Promise<DeviceCredentials | null>;
  randomBytes: RandomBytes;
  WebSocketImpl?: WebSocketConstructor;
}

const MAX_FRAME_BYTES = 64 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fitsFrame(raw: string): boolean {
  if (raw.length > MAX_FRAME_BYTES) return false;
  let bytes = 0;
  for (const char of raw) {
    const cp = char.codePointAt(0)!;
    bytes += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    if (bytes > MAX_FRAME_BYTES) return false;
  }
  return true;
}

export function parseServerEvent(raw: unknown): WSEvent | null {
  if (typeof raw !== 'string' || !fitsFrame(raw)) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!record(value) || typeof value.id !== 'string' || !value.id || value.id.length > 128 ||
      !record(value.payload)) return null;
  const p = value.payload;
  if (value.type === 'agent_state') {
    if (value.id !== 'agent_state' ||
        !['idle', 'parsing', 'routing'].includes(p.supervisor as string) ||
        !['idle', 'executing', 'healing'].includes(p.machinePeer as string) ||
        !['idle', 'watching', 'classifying'].includes(p.monitor as string) ||
        !['idle', 'calling', 'done'].includes(p.mcpGuy as string)) return null;
    return value as AgentStateEvent;
  }
  // Log, health and escalation alerts: exactly the known fields and values.
  if (value.type === 'alert') return parseAlertFrame(value);
  if (value.type === 'billing_limit') {
    // Everything the paywall may open is checked here, before anyone sees it.
    const status = parseBillingStatus(p);
    if (!status || typeof status.message !== 'string') return null;
    return { id: value.id, type: 'billing_limit', payload: { ...status, message: status.message } };
  }
  if (value.type !== 'ping' && value.type !== 'hello' && value.type !== 'progress' &&
      value.type !== 'hitl_request' && value.type !== 'success' && value.type !== 'error') return null;
  if (value.type !== 'ping' && typeof p.message !== 'string') return null;
  if (p.message !== undefined && typeof p.message !== 'string') return null;
  if (p.approvalId !== undefined && typeof p.approvalId !== 'string') return null;
  if (p.reasons !== undefined && (!Array.isArray(p.reasons) || !p.reasons.every(r => typeof r === 'string'))) return null;
  if (p.expiresAt !== undefined && (typeof p.expiresAt !== 'number' || !Number.isFinite(p.expiresAt))) return null;
  if (p.description !== undefined && typeof p.description !== 'string') return null;
  if (p.command !== undefined && typeof p.command !== 'string') return null;
  if (p.serverTime !== undefined && (typeof p.serverTime !== 'number' || !Number.isFinite(p.serverTime))) return null;
  if (p.features !== undefined && (!Array.isArray(p.features) || p.features.length > 16 ||
      !p.features.every(f => typeof f === 'string' && f.length > 0 && f.length <= 32))) return null;
  if (value.type === 'hitl_request') {
    if (!p.approvalId || !Array.isArray(p.reasons)) return null;
    if (p.onCall !== undefined || p.requestedBy !== undefined) {
      if (p.onCall !== true || !isOnCallName(p.requestedBy)) return null;
    }
  }
  return value as WSEvent;
}

/**
 * A request in flight. `id` is the id the daemon will answer under; `result`
 * settles on that id's terminal event (success, error or hitl_request) and
 * rejects if the connection drops first.
 */
export interface SentRequest {
  id: string;
  result: Promise<TerminalEvent>;
}

/**
 * Called with the request id after it is chosen and before the frame is sent,
 * so the caller can register it (e.g. in the command store) before any reply
 * can arrive. If it throws, nothing is sent and the error is rethrown.
 */
export type BeforeSend = (id: string) => void;

interface Pending<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

export class VIGYLWSClient extends EventEmitter<Events> {
  private socket?: SocketLike;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private active = false;
  private ready = false;
  private failures = 0;
  private sequence = 0;
  private connecting?: Pending<void>;
  private connectionPromise?: Promise<void>;
  private readonly pending = new Map<string, Pending<TerminalEvent>>();
  private readonly url: string;
  private readonly workspaceId: string;

  constructor(workspace: Workspace, private readonly options: ClientOptions) {
    super();
    validateEndpoint(workspace.host, workspace.port);
    this.url = 'ws://' + workspace.host + ':' + workspace.port;
    this.workspaceId = workspace.id;
  }

  get connected(): boolean { return this.ready; }

  connect(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.connectionPromise) return this.connectionPromise;
    this.connectionPromise = new Promise<void>((resolve, reject) => {
      this.connecting = { resolve, reject };
    });
    const result = this.connectionPromise;
    if (!this.active) {
      this.active = true;
      this.failures = 0;
      void this.attempt();
    }
    return result;
  }

  private async attempt(): Promise<void> {
    const generation = ++this.generation;
    this.handshakeTimer = setTimeout(() => {
      if (generation === this.generation) this.lost(0);
    }, HANDSHAKE_TIMEOUT_MS);
    try {
      const credentials = await this.options.getCredentials(this.workspaceId);
      if (!this.active || generation !== this.generation) return;
      if (!credentials) {
        this.lost(4001);
        return;
      }
      const headers = buildAuthHeaders(credentials, { randomBytes: this.options.randomBytes });
      const WebSocketImpl = this.options.WebSocketImpl ??
        (globalThis.WebSocket as unknown as WebSocketConstructor);
      const socket = new WebSocketImpl(this.url, undefined, { headers });
      this.socket = socket;
      socket.addEventListener('message', ({ data }) => {
        if (this.socket === socket && generation === this.generation) this.receive(data);
      });
      socket.addEventListener('close', ({ code }) => {
        if (this.socket === socket && generation === this.generation) this.lost(code);
      });
      // Both ws and React Native emit close after a transport error. Wait for
      // its code rather than scheduling a retry before an auth refusal arrives.
      socket.addEventListener('error', () => {});
    } catch (error) {
      // Credentials that cannot be signed will not fix themselves by waiting:
      // stop the way a 4001 does instead of retrying every 30 s for ever.
      if (this.active && generation === this.generation) this.lost(error instanceof AuthConfigError ? 4001 : 0);
    }
  }

  private clearTimers(): void {
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.handshakeTimer);
    this.reconnectTimer = undefined;
    this.handshakeTimer = undefined;
  }

  private settleConnect(error?: Error): void {
    const pending = this.connecting;
    this.connecting = undefined;
    this.connectionPromise = undefined;
    if (error) pending?.reject(error);
    else pending?.resolve();
  }

  private resetConnection(error: Error): void {
    ++this.generation;
    this.clearTimers();
    const socket = this.socket;
    this.socket = undefined;
    this.ready = false;
    this.settleConnect(error);
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    try { socket?.close(); } catch { /* already closed */ }
  }

  private lost(code: number): void {
    const unauthorized = code === 4001;
    if (unauthorized) this.active = false;
    this.resetConnection(new Error(unauthorized ? 'Unauthorized' : 'Connection closed'));
    if (this.active) {
      const cap = Math.min(30_000, 1000 * 2 ** Math.min(this.failures++, 5));
      let random = 128;
      try { random = this.options.randomBytes(1)[0] ?? 128; } catch { /* use midpoint jitter */ }
      const delay = Math.round(cap * (0.75 + random / 1020));
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        if (this.active) void this.attempt();
      }, delay);
    }
    this.emit('disconnected');
    if (unauthorized) this.emit('unauthorized');
  }

  disconnect(): void {
    const wasActive = this.active;
    this.active = false;
    this.resetConnection(new Error('Disconnected'));
    if (wasActive) this.emit('disconnected');
  }

  private nextId(): string {
    return makeNonce(this.options.randomBytes) + '-' + (++this.sequence).toString(36);
  }

  private receive(raw: unknown): void {
    const event = parseServerEvent(raw);
    if (!event) return;
    if (event.type === 'ping') {
      try {
        const pong: ClientMessage = { id: this.nextId(), type: 'pong', payload: {} };
        this.socket?.send(JSON.stringify(pong));
      } catch { this.lost(0); }
      return;
    }
    if (event.type === 'hello' && !this.ready) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
      this.ready = true;
      this.failures = 0;
      this.settleConnect();
      this.emit('connected');
    }
    if (!this.ready) return;
    switch (event.type) {
      case 'hello': this.emit('hello', event); break;
      case 'progress': this.emit('progress', event); break;
      case 'agent_state': this.emit('agent_state', event); break;
      case 'billing_limit': this.emit('billing_limit', event); break;
      case 'alert': this.emit('alert', event); break;
      case 'success':
      case 'error':
      case 'hitl_request': {
        // A forwarded approval carries the requester's id, not one of our replies.
        if (event.type === 'hitl_request' && event.payload.onCall) {
          this.emit('hitl_request', event);
          break;
        }
        const request = this.pending.get(event.id);
        this.pending.delete(event.id);
        request?.resolve(event);
        if (event.type === 'success') this.emit('success', event);
        else if (event.type === 'error') this.emit('error', event);
        else this.emit('hitl_request', event);
        break;
      }
    }
    this.emit('event', event);
  }

  // Synchronous on purpose (found in review): the caller learns the id, and can
  // register it, before the frame leaves, and a send that cannot happen fails
  // before anything is registered for it.
  private send(type: 'command' | 'approve' | 'deny', payload: ClientMessage['payload'], beforeSend?: BeforeSend): SentRequest {
    const socket = this.socket;
    if (!this.ready || !socket || socket.readyState !== 1) throw new Error('Not connected');
    const id = this.nextId();
    beforeSend?.(id);
    const message: ClientMessage = { id, type, payload };
    const result = new Promise<TerminalEvent>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        socket.send(JSON.stringify(message));
      } catch {
        this.pending.delete(id);
        reject(new Error('Could not send request'));
      }
    });
    return { id, result };
  }

  command(text: string, beforeSend?: BeforeSend): SentRequest {
    return this.send('command', { text }, beforeSend);
  }

  approve(approvalId: string, beforeSend?: BeforeSend): SentRequest {
    return this.send('approve', { approvalId }, beforeSend);
  }

  deny(approvalId: string, beforeSend?: BeforeSend): SentRequest {
    return this.send('deny', { approvalId }, beforeSend);
  }
}
