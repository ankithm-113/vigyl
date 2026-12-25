/**
 * WebSocket interface: a persistent connection for the Month 3 mobile app.
 *
 * Telegram stays. This exists because an app needs a real event stream rather
 * than a bot API, and because the approval gate is far better served by a
 * connection that can push than by polling.
 *
 * ## Why the authentication here is not the guide's
 *
 * The build guide's `verifySignature(signature, deviceId)` does this:
 *
 *     if (!signature || !deviceId) return false;
 *     return this.authorizedKeys.has(deviceId);
 *
 * It takes a signature and never looks at it. A device id is not a secret — it
 * travels in every request, it ends up in logs, and the guide's own file format
 * stores a list of them in plain text. So anyone who learns one gets a shell on
 * the server, which is the whole of Vigyl's threat model in one line.
 *
 * What is here instead:
 *
 *   - **A shared secret per device.** The id names the device; the secret
 *     proves it.
 *   - **HMAC-SHA256 over device id, timestamp and nonce**, compared with
 *     `timingSafeEqual` so the comparison cannot be timed.
 *   - **A freshness window.** A signature older than two minutes is refused,
 *     so a captured one is not useful tomorrow.
 *   - **A nonce, remembered for the window.** A signature captured and replayed
 *     inside the window is refused too.
 *   - **Loopback by default.** The server binds 127.0.0.1 unless told
 *     otherwise, because a daemon that runs shell commands should not be
 *     listening on every interface by default.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server as HttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { promises as fsp, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { logger } from './logger';
import { audit } from './audit-log';
import type { RelayGrant } from './relay-client';
import type { TeamManager } from './team';
import type { ApprovalDelegate } from './hitl';
import type { OnCallStore } from './oncall';
import { METRICS_MESSAGES, type MetricsOutcome } from './metrics';
import type { AnalysisOutcome, ApprovalRequiredResult, BillingStatus } from './daemon';
import type { InvestigationOutcome } from './investigate-command';
import { buildInbox, inboxText, type InboxItem, type InboxSources } from './inbox';
import { checkImage, diagnosisText, FEATURE_IMAGES_RELAY, maxBase64Chars, MAX_IMAGE_BYTES, RELAY_MAX_IMAGE_BYTES, type ImageDiagnosis, type ImageInput } from './image-diagnosis';
import type { ModelImage } from './llm';
import type { PanelService } from './panels';
import { IDLE_AGENT_STATE, type AgentState, type AgentStateSource, type McpProgressEntry } from './agent-state';
import { DeviceAlertLimiter, type AlertEvent, type AlertFeedLike, type AlertRecord } from './alerts';
import type { WarRoomView } from './warroom';
import { FullOutputCache, applyLowBandwidth, isRequestId, logsReplyText } from './low-bandwidth';
import {
  NO_INTERFACES,
  buildServerInfo,
  loadOrCreateServerId,
  type DaemonServerFacts,
  type ServerInfo,
  type ServerInterfaces,
} from './server-identity';

const NL = String.fromCharCode(10);

export const DEFAULT_WS_PORT = 8472;
export const KEEPALIVE_INTERVAL_MS = 30_000;

/** How far a signature's timestamp may be from ours, either way. */
export const SIGNATURE_WINDOW_MS = 120_000;

/** A single message larger than this is refused unread. */
/**
 * True only for addresses that never leave this machine: localhost,
 * 127.0.0.0/8 and ::1. Anything else (a LAN address, 0.0.0.0 or ::, which
 * mean every interface) puts the daemon's shell on the network.
 */
export function isLoopbackHost(host: string): boolean {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (h === 'localhost') return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  const v4 = h.startsWith('::ffff:') ? h.slice('::ffff:'.length) : h;
  const parts = v4.split('.');
  if (parts.length !== 4) return false;
  const numeric = parts.every((p) => p.length > 0 && p.length <= 3 && [...p].every((c) => c >= '0' && c <= '9') && Number(p) <= 255);
  // 127.0.0.0/8 is loopback; '127.0.0.1.example.com' has more than four parts.
  return numeric && parts[0] === '127';
}

/** The warning logged when ws.host is not loopback, or null when it is. */
export function lanBindingWarning(host: string): string | null {
  if (isLoopbackHost(host)) return null;
  const where = host === '0.0.0.0' || host === '::' ? 'every network interface' : host;
  return (
    'WebSocket server is listening on ' + where + ', reachable from the network. ' +
    'Traffic is plain ws:// with no TLS: anyone on the network can read commands and output, ' +
    'and the device secret is the only thing stopping them from running commands. ' +
    'Set ws.host to 127.0.0.1 unless a phone on a trusted network needs to connect.'
  );
}

export const MAX_MESSAGE_BYTES = 64 * 1024;

const TOTP_CODE = new RegExp('^[0-9]{6}$');

/**
 * Part 3 feature 164: the largest frame when images are on (images.enabled):
 * a 5 MB image as base64 plus the rest of the frame. Only a `command` frame
 * that carries an `image` may be this big; anything else over
 * MAX_MESSAGE_BYTES is still refused. With images off the socket's own cap
 * stays at MAX_MESSAGE_BYTES.
 */
export const MAX_IMAGE_FRAME_BYTES = maxBase64Chars(MAX_IMAGE_BYTES) + MAX_MESSAGE_BYTES;

/** What a relayed phone is told about an image over the relay's limit (the app says the same before sending). */
export function relayImageRefusal(): string {
  return 'This phone reaches the server through the relay, which carries images up to ' + Math.round(RELAY_MAX_IMAGE_BYTES / 1024) +
    ' KB. Send a smaller image, or connect on the same network for images up to ' + Math.round(MAX_IMAGE_BYTES / (1024 * 1024)) + ' MB.';
}

export const HEADER_DEVICE = 'x-vigyl-device';
export const HEADER_SIGNATURE = 'x-vigyl-signature';
export const HEADER_TIMESTAMP = 'x-vigyl-timestamp';
export const HEADER_NONCE = 'x-vigyl-nonce';

// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------

/** 'inbox' (part 3 feature 167): the agent inbox for this device. Read-only. */
export type ClientMessageType = 'command' | 'approve' | 'deny' | 'pong' | 'inbox';

export interface ClientMessage {
  id: string;
  type: ClientMessageType;
  payload: {
    text?: string;
    approvalId?: string;
    /**
     * On `command` (part 2, feature 71): the phone is on a weak connection.
     * The result's output comes back summarized (first and last lines and a
     * count) and the full output is kept for `/logs <request id>`. Additive:
     * an older daemon drops the field and sends everything.
     */
    low_bandwidth?: boolean;
    /**
     * On `approve` (part 3, feature 139): a 6-digit code from the device's
     * authenticator, for a step-up approval. Checked against this device's
     * own enrolled secret, once. Additive: an older app never sends it.
     */
    totp?: string;
    /**
     * On `command` (part 3 feature 164): a screenshot or photo to diagnose,
     * PNG or JPEG as base64. The daemon only reads it: nothing runs from an
     * image. Refused unless images.enabled.
     */
    image?: ImageInput;
  };
}

export type ServerEventType =
  | 'progress'
  | 'hitl_request'
  | 'success'
  | 'error'
  | 'ping'
  | 'hello'
  /**
   * A command was refused by the free-tier limit (Days 19-21). Sent just before
   * that request's readable `error`, under the same id, for the paywall.
   * Additive: older apps drop the unknown type and show the error text.
   */
  | 'billing_limit'
  /** Part 3 feature 167: the agent inbox, in reply to an `inbox` frame (a /inbox command is answered with `success`). */
  | 'inbox';

/**
 * The four agents' state, sent to every connected device when it changes and
 * once right after `hello`. Additive: older apps ignore the type.
 */
export interface AgentStateEvent {
  id: 'agent_state';
  type: 'agent_state';
  /**
   * Part 3 feature 122: `mcpProgress` lists long MCP calls still running, so a
   * device that reconnects mid-deploy sees it. Additive and present only when
   * something is running: older apps ignore the extra field.
   */
  payload: AgentState & { mcpProgress?: McpProgressEntry[] };
}

/**
 * Part 2 feature 92: one war room's live view, sent to every team device
 * whenever it changes (warroom.ts). Additive: older apps ignore the type.
 */
export interface WarRoomEvent {
  id: 'warroom';
  type: 'warroom';
  payload: WarRoomView;
}

/** Where war-room changes come from (the daemon's WarRoomService). */
export interface WarRoomFeedLike {
  on(listener: (view: WarRoomView) => void): () => void;
}

export interface ServerEvent {
  id: string;
  type: ServerEventType;
  payload: {
    message?: string;
    approvalId?: string;
    reasons?: string[];
    expiresAt?: number;
    description?: string;
    /**
     * On `hitl_request`: exactly what will run if approved, the shell command or
     * the tool name with its arguments. The description is the model's summary;
     * an approval screen must show this. Additive, so older apps ignore it.
     */
    command?: string;
    /**
     * On `hitl_request` (part 3, feature 139): this approval needs a second
     * factor. 'totp' and 'either' mean the app should ask for an
     * authenticator code and send it as `totp` with the approve frame.
     * Additive, so older apps ignore it (and their approve is refused with a
     * step-up message, leaving the approval pending).
     */
    stepUp?: { factor: 'totp' | 'second_approver' | 'either'; rule: string };
    /**
     * On `hello`: the daemon's clock in ms. Approval deadlines (`expiresAt`)
     * are set by this clock, so the app measures them against it, not against
     * the phone's own clock, which may be off by up to the two-minute window
     * the handshake allows. Additive.
     */
    serverTime?: number;
    /** On `billing_limit`: plan, usage and where to upgrade. */
    plan?: 'free' | 'pro' | 'team' | 'enterprise';
    used?: number;
    limit?: number | null;
    upgradeUrl?: string;
    checkoutUrl?: string;
    data?: unknown;
    /**
     * On a `hitl_request` sent to the device on call (Month 7): true, with the
     * requester's team name. The requester's own frame has neither. Additive.
     */
    onCall?: boolean;
    requestedBy?: string;
    /**
     * On `hello`: what this server answers beyond commands, so the app asks
     * only a server that has it ('alerts': the /alerts reply and alert
     * frames). Additive.
     */
    features?: string[];
    /**
     * Part 3 feature 142: the trace record behind this result or approval
     * (vigyl why <id>, the dashboard's /why/<id>). Additive.
     */
    traceId?: string;
  };
}

/** A result's step-up field, only in the shape the daemon makes. */
function stepUpOf(value: unknown): { factor: 'totp' | 'second_approver' | 'either'; rule: string } | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const { factor, rule } = value as Record<string, unknown>;
  if (factor !== 'totp' && factor !== 'second_approver' && factor !== 'either') return undefined;
  return { factor, rule: typeof rule === 'string' ? rule.slice(0, 64) : '' };
}

/**
 * Parse a client frame.
 *
 * Returns a reason instead of throwing: a malformed frame is an ordinary event
 * on a public-ish socket, not an exceptional one.
 */
export function parseClientMessage(raw: string, options: { allowImage?: boolean } = {}): { message?: ClientMessage; reason?: string } {
  const big = raw.length > MAX_MESSAGE_BYTES;
  if (big && (options.allowImage !== true || raw.length > MAX_IMAGE_FRAME_BYTES)) return { reason: 'message too large' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { reason: 'not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { reason: 'not an object' };
  }

  const candidate = parsed as Partial<ClientMessage>;
  const id = typeof candidate.id === 'string' && candidate.id !== '' ? candidate.id : undefined;
  if (!id) return { reason: 'missing id' };
  if (id.length > 128) return { reason: 'id too long' };

  const type = candidate.type;
  if (type !== 'command' && type !== 'approve' && type !== 'deny' && type !== 'pong' && type !== 'inbox') {
    return { reason: `unknown type: ${String(type)}` };
  }

  const payload = (candidate.payload ?? {}) as ClientMessage['payload'];
  if (typeof payload !== 'object' || payload === null) return { reason: 'payload is not an object' };

  const rawImage = (payload as { image?: unknown }).image;
  if (rawImage !== undefined) {
    // Only a command carries an image, and only where images are on.
    if (type !== 'command' || options.allowImage !== true) return { reason: 'images are not accepted here' };
    const image = rawImage as Partial<ImageInput> | null;
    if (typeof image !== 'object' || image === null || typeof image.mime !== 'string' || typeof image.data !== 'string') return { reason: 'image must be { mime, data }' };
    const note = typeof payload.text === 'string' ? payload.text.trim().slice(0, 500) : '';
    return { message: { id, type, payload: { text: note, image: { mime: image.mime, data: image.data } } } };
  }
  // A big frame is only ever an image.
  if (big) return { reason: 'message too large' };

  if (type === 'inbox') return { message: { id, type, payload: {} } };

  if (type === 'command') {
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (text === '') return { reason: 'command has no text' };
    // Only a literal true counts: anything else is a full-output request.
    return { message: { id, type, payload: { text, ...(payload.low_bandwidth === true ? { low_bandwidth: true } : {}) } } };
  }

  if (type === 'approve' || type === 'deny') {
    const approvalId = typeof payload.approvalId === 'string' ? payload.approvalId.trim() : '';
    if (approvalId === '') return { reason: `${type} has no approvalId` };
    // Part 3: only exactly six digits is a code; anything else is dropped, not guessed at.
    if (type === 'approve' && payload.totp !== undefined) {
      if (typeof payload.totp !== 'string' || !TOTP_CODE.test(payload.totp)) return { reason: 'totp must be six digits' };
      return { message: { id, type, payload: { approvalId, totp: payload.totp } } };
    }
    return { message: { id, type, payload: { approvalId } } };
  }

  return { message: { id, type, payload: {} } };
}

// ---------------------------------------------------------------------------
// Devices and signatures
// ---------------------------------------------------------------------------

export interface AuthorizedDevice {
  deviceId: string;
  /** Hex or base64; compared as bytes. */
  secret: string;
  label?: string;
}

/**
 * The string that gets signed.
 *
 * Includes the timestamp and nonce so a signature is bound to one moment and
 * one attempt. Newline-separated with no escaping needed because none of the
 * three fields may contain a newline — `isValidDeviceId` and the hex checks
 * below enforce that.
 */
export function canonicalString(deviceId: string, timestamp: string, nonce: string): string {
  return [deviceId, timestamp, nonce].join(NL);
}

export function sign(secret: string, deviceId: string, timestamp: string, nonce: string): string {
  return createHmac('sha256', secret)
    .update(canonicalString(deviceId, timestamp, nonce))
    .digest('hex');
}

export function isValidDeviceId(id: string): boolean {
  return /^[A-Za-z0-9_-]{4,64}$/.test(id);
}

/** Constant-time compare of two hex signatures. */
export function signaturesMatch(expected: string, provided: string): boolean {
  if (typeof provided !== 'string') return false;
  if (!/^[0-9a-f]{64}$/i.test(provided)) return false;

  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(provided.toLowerCase(), 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export type AuthFailure =
  | 'missing_headers'
  | 'bad_device_id'
  | 'unknown_device'
  | 'stale_timestamp'
  | 'replayed_nonce'
  | 'bad_signature';

export type AuthResult =
  | { ok: true; device: AuthorizedDevice }
  | { ok: false; failure: AuthFailure };

/**
 * Remembers nonces for as long as a signature could still be fresh.
 *
 * Without this, a captured signature can be replayed as many times as you like
 * for two minutes — which is plenty to run a command.
 */
export class NonceCache {
  private readonly seen = new Map<string, number>();

  constructor(private readonly windowMs: number = SIGNATURE_WINDOW_MS) {}

  /** True if this nonce is new; false if it has been used. */
  claim(key: string, now: number = Date.now()): boolean {
    this.sweep(now);
    if (this.seen.has(key)) return false;
    this.seen.set(key, now);
    return true;
  }

  get size(): number {
    return this.seen.size;
  }

  private sweep(now: number): void {
    for (const [key, at] of this.seen) {
      if (now - at > this.windowMs * 2) this.seen.delete(key);
    }
  }
}

export interface AuthHeaders {
  [key: string]: string | string[] | undefined;
}

/**
 * Decide whether a connection may proceed.
 *
 * Every rejection returns the same way, and the caller tells the client only
 * "unauthorized" — an attacker should not learn whether the device id exists,
 * whether the clock is off, or which header was wrong.
 */
export function authenticate(
  headers: AuthHeaders,
  devices: ReadonlyMap<string, AuthorizedDevice>,
  nonces: NonceCache,
  now: number = Date.now(),
): AuthResult {
  const header = (name: string): string => {
    const value = headers[name];
    return typeof value === 'string' ? value.trim() : '';
  };

  const deviceId = header(HEADER_DEVICE);
  const signature = header(HEADER_SIGNATURE);
  const timestamp = header(HEADER_TIMESTAMP);
  const nonce = header(HEADER_NONCE);

  if (deviceId === '' || signature === '' || timestamp === '' || nonce === '') {
    return { ok: false, failure: 'missing_headers' };
  }
  if (!isValidDeviceId(deviceId)) return { ok: false, failure: 'bad_device_id' };
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) return { ok: false, failure: 'missing_headers' };

  const sentAt = Number(timestamp);
  if (!Number.isFinite(sentAt)) return { ok: false, failure: 'stale_timestamp' };
  if (Math.abs(now - sentAt) > SIGNATURE_WINDOW_MS) {
    return { ok: false, failure: 'stale_timestamp' };
  }

  const device = devices.get(deviceId);
  if (!device) {
    // Still do the work, so an unknown device does not answer faster than a
    // known one with a wrong signature.
    signaturesMatch(sign('placeholder', deviceId, timestamp, nonce), signature);
    return { ok: false, failure: 'unknown_device' };
  }

  if (!signaturesMatch(sign(device.secret, deviceId, timestamp, nonce), signature)) {
    return { ok: false, failure: 'bad_signature' };
  }

  // Claimed only after the signature is proven, so an attacker cannot burn
  // nonces for a device they cannot sign for.
  if (!nonces.claim(`${deviceId}:${nonce}`, now)) {
    return { ok: false, failure: 'replayed_nonce' };
  }

  return { ok: true, device };
}

/** Where the device list lives: `<workspace>/.vigyl/authorized_devices.json`. */
export function devicesPath(workspaceRoot: string): string {
  // The guide used process.cwd(), which is wherever the daemon happened to be
  // started from.
  return path.join(workspaceRoot, '.vigyl', 'authorized_devices.json');
}

export function parseDevices(contents: string): Map<string, AuthorizedDevice> {
  const devices = new Map<string, AuthorizedDevice>();

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    logger.warn('authorized_devices.json is not valid JSON; no devices loaded');
    return devices;
  }
  if (!Array.isArray(parsed)) {
    logger.warn('authorized_devices.json should be an array; no devices loaded');
    return devices;
  }

  for (const entry of parsed) {
    const device = entry as Partial<AuthorizedDevice>;
    if (typeof device.deviceId !== 'string' || !isValidDeviceId(device.deviceId)) {
      logger.warn('Ignoring device with an invalid id');
      continue;
    }
    if (typeof device.secret !== 'string' || device.secret.length < 32) {
      // A short secret is worse than none: it looks like security.
      logger.warn('Ignoring device with a missing or too-short secret', {
        deviceId: device.deviceId,
      });
      continue;
    }
    devices.set(device.deviceId, {
      deviceId: device.deviceId,
      secret: device.secret,
      ...(device.label === undefined ? {} : { label: device.label }),
    });
  }

  return devices;
}

export function loadDevices(workspaceRoot: string): Map<string, AuthorizedDevice> {
  try {
    return parseDevices(readFileSync(devicesPath(workspaceRoot), 'utf8'));
  } catch {
    return new Map();
  }
}

/** Mint a device the app can use. The secret is shown once, by the caller. */
export async function addDevice(
  workspaceRoot: string,
  label?: string,
  /** Who added it, for the audit log: 'owner' (the CLI) or the redeeming teammate's name. */
  actor = 'owner',
): Promise<AuthorizedDevice> {
  const file = devicesPath(workspaceRoot);
  const existing = loadDevices(workspaceRoot);

  const device: AuthorizedDevice = {
    deviceId: randomBytes(12).toString('hex'),
    secret: randomBytes(32).toString('hex'),
    ...(label === undefined ? {} : { label }),
  };
  existing.set(device.deviceId, device);

  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify([...existing.values()], null, 2), {
    encoding: 'utf8',
    // Owner-only: this file is equivalent to a password for the daemon.
    mode: 0o600,
  });
  audit(path.dirname(file), { type: 'device_added', actor, target: device.deviceId, outcome: 'success', detail: label === undefined ? {} : { label } });

  return device;
}

/** Devices on file, newest last, without their secrets. */
export function listDevices(workspaceRoot: string): Array<Omit<AuthorizedDevice, 'secret'>> {
  return [...loadDevices(workspaceRoot).values()].map(({ deviceId, label }) => ({
    deviceId,
    ...(label === undefined ? {} : { label }),
  }));
}

/**
 * Remove a device.
 *
 * Returns false when it was not there, so a caller can say "no such device"
 * rather than reporting a revocation that did not happen. An existing
 * connection is not torn down by this: the daemon drops it at the next
 * reconnect, which is the honest thing to tell the operator.
 */
export async function revokeDevice(workspaceRoot: string, deviceId: string, actor = 'owner'): Promise<boolean> {
  const devices = loadDevices(workspaceRoot);
  if (!devices.delete(deviceId)) return false;

  const file = devicesPath(workspaceRoot);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify([...devices.values()], null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });
  audit(path.dirname(file), { type: 'device_revoked', actor, target: deviceId, outcome: 'success' });
  return true;
}

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

/** What the server needs from the daemon. Narrow, so tests can fake it. */
export interface WsDaemonLike {
  /** Plan and usage for /billing; absent means not offered. */
  billingStatus?(): BillingStatus;
  handleCommand(
    text: string,
    onProgress: (message: string) => void,
    options?: { owner?: string; delegates?: readonly ApprovalDelegate[] },
  ): Promise<unknown>;
  approve(
    approvalId: string,
    onProgress: (message: string) => void,
    options?: { owner?: string; stepUp?: { totp?: string } },
  ): Promise<unknown>;
  deny(approvalId: string, options?: { owner?: string }): boolean;
  /** Optional: undefined once an approval is no longer pending, so a pushed one is not shown again. */
  approvalRisk?(approvalId: string): unknown;
  /** Optional: a daemon that reports agent activity for the pipeline screen. */
  readonly agentState?: AgentStateSource;
  /** Model, start time and connected MCP server names for /server; absent means not offered. */
  serverFacts?(): DaemonServerFacts;
  /** "/analyze <path or service>" (Month 7); absent means not offered. */
  analyze?(argument: string, options: { owner?: string; onProgress?: (message: string) => void }): Promise<AnalysisOutcome>;
  /** "/investigate <title or alert id>" (Month 13), read-only; absent means not offered. */
  investigate?(argument: string, options: { owner?: string; onProgress?: (message: string) => void }): Promise<InvestigationOutcome>;
  /** The Datadog snapshot for /metrics (Month 7); absent means not configured. */
  metrics?(): Promise<MetricsOutcome>;
  /** Log, health and escalation alerts for the app; absent means none are sent. */
  readonly alerts?: AlertFeedLike;
  /** Part 2: war-room views for every team device; absent means none are sent. */
  readonly warRooms?: WarRoomFeedLike;
  /** CPU, memory and disk with the current health alerts, for /health (part 2); absent means not offered. */
  healthSnapshot?(): Promise<{ metrics: { cpuPercent: number; memoryPercent: number; diskPercent?: number }; alerts: Array<{ message: string }> }>;
}

/**
 * What this server answers for the phone beyond commands, in `hello`, so the
 * app asks only a server that has it. Part 2 (features 67-72): summarized
 * results and /logs, /health, and the incident commands the incident screen reads.
 */
export const MOBILE_FEATURES: readonly string[] = ['low_bandwidth', 'logs', 'incidents'];

/** /panel <what to show>, /panel show <id>, /panels (part 3 feature 165). */
const PANEL_COMMAND = new RegExp('^/panels?( |$)', 'i');

export interface WsServerOptions {
  port?: number;
  /** Defaults to loopback: this daemon runs shell commands. */
  host?: string;
  workspaceRoot: string;
  keepaliveMs?: number;
  /** Test seam: supply devices instead of reading the file. */
  devices?: Map<string, AuthorizedDevice>;
  /** Team invites (Month 4 Days 15-16). Without it, /invite and redemption are off. */
  team?: TeamManager;
  /** The on-call schedule (Month 7). Needs `team`; without either, /oncall is off and approvals stay with the requester. */
  onCall?: OnCallStore;
  /**
   * Which interfaces are up, for /server (Month 6 Day 3). A function because
   * Slack and the dashboard start after this server does. Absent: all false.
   */
  interfaces?: () => Partial<ServerInterfaces>;
  /**
   * The relay (Month 10): answers /relay with a client credential for the
   * asking device. Absent: /relay is refused.
   */
  relay?: RelayGrantSource;
  /**
   * False: do not open a listener. Relayed devices are still served (the relay
   * is on and the LAN WebSocket is off). Default true.
   */
  listen?: boolean;
  /** Test seam: the clock and machine facts /server reports. */
  serverInfoHost?: { hostname?: () => string; platform?: string; arch?: string; now?: () => number };
  /** Test seam: the per-device alert cap (20 a minute) and its clock. */
  alertLimiter?: ConstructorParameters<typeof DeviceAlertLimiter>[0];
  /** Part 3 feature 167: the agent inbox (daemon.inboxSources()). Absent: /inbox is refused. */
  inbox?: { sources: InboxSources; maxItems?: number; summaryDays?: number };
  /** Part 3 feature 164: image diagnosis (images.enabled). Absent: an image frame is refused. */
  images?: { maxBytes: number; diagnose(image: ModelImage, note: string | undefined, owner: string): Promise<ImageDiagnosis> };
  /** Part 3 feature 165: /panel and /panels. Absent: refused. */
  panels?: PanelService;
}

/** The one plain-HTTP route: a teammate trading an invite for device credentials. */
export const REDEEM_PATH = '/invite/redeem';
const MAX_REDEEM_BYTES = 2048;
const REDEEM_WINDOW_MS = 10 * 60 * 1000;
const MAX_REDEEMS_PER_WINDOW = 5;

/** A request body up to `limit` bytes, or a rejection. */
function readBody(request: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/**
 * What a connected device's socket must offer. A ws WebSocket for a direct
 * connection; a RelayChannel (relay-client.ts) for one through the relay, which
 * seals every frame it sends and opens every frame it receives.
 */
export interface DeviceSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  ping(): void;
  terminate(): void;
  on(event: 'message', listener: (data: unknown) => void): unknown;
  on(event: 'pong' | 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

/** Hands a device a relay client credential (relay-client.ts RelayClient). */
export interface RelayGrantSource {
  grantFor(deviceId: string): RelayGrant | undefined;
}

interface Connected {
  socket: DeviceSocket;
  deviceId: string;
  connectedAt: number;
  alive: boolean;
  /** Came through the hosted relay (admitRelayed): its frames are capped at the relay's size. */
  relayed: boolean;
}

export class VigylWebSocketServer {
  private readonly devices: Map<string, AuthorizedDevice>;
  private readonly nonces = new NonceCache();
  private readonly clients = new Map<string, Connected>();
  /** Part 2 feature 98: where each device last connected from directly (never banned). */
  private readonly lastAddresses = new Map<string, string>();
  private readonly redeemAttempts = new Map<string, number[]>();
  private readonly keepaliveMs: number;
  private http?: HttpServer;
  private wss?: import('ws').WebSocketServer;
  private keepalive?: NodeJS.Timeout;
  private agentListener?: (state: Readonly<AgentState>) => void;
  private stopAlerts?: () => void;
  private stopWarRooms?: () => void;
  private readonly alertLimiter: DeviceAlertLimiter;
  /** Read or made on the first /server, then kept for this process. */
  private serverId?: string;
  /** Fallback start time when the daemon does not report its own. */
  private readonly createdAt = Date.now();
  /** Approvals pushed from a chat (pushApproval), shown again to an owner device that connects later. */
  private readonly pushedApprovals = new Map<string, { event: ServerEvent; expiresAt: number }>();
  /** The full output behind each device's summarized (low-bandwidth) results, for /logs. Memory only. */
  private readonly fullOutputs = new FullOutputCache();

  constructor(
    private readonly daemon: WsDaemonLike,
    private readonly options: WsServerOptions,
  ) {
    this.devices = options.devices ?? loadDevices(options.workspaceRoot);
    this.keepaliveMs = options.keepaliveMs ?? KEEPALIVE_INTERVAL_MS;
    this.alertLimiter = new DeviceAlertLimiter(options.alertLimiter);
  }

  get connectionCount(): number {
    return this.clients.size;
  }

  get deviceCount(): number {
    return this.devices.size;
  }

  async start(): Promise<number> {
    // A second start would orphan the first listener, timer and keepalive.
    if (this.http || this.keepalive) throw new Error('WebSocket server already started');
    if (this.options.listen === false) {
      this.startTimers();
      logger.info('WebSocket server serving relayed devices only (no listener)', { devices: this.devices.size });
      return 0;
    }
    const { WebSocketServer } = await import('ws');

    this.http = createServer((request, response) => {
      void this.onHttp(request, response);
    });

    // The socket's own cap: an image frame is the only thing allowed past 64 KB.
    this.wss = new WebSocketServer({ server: this.http, maxPayload: this.options.images === undefined ? MAX_MESSAGE_BYTES : MAX_IMAGE_FRAME_BYTES });
    this.wss.on('connection', (socket, request) => this.onConnection(socket, request));

    const host = this.options.host ?? '127.0.0.1';
    const port = this.options.port ?? DEFAULT_WS_PORT;

    await new Promise<void>((resolve, reject) => {
      this.http?.once('error', reject);
      this.http?.listen(port, host, () => resolve());
    });

    this.startTimers();

    const actual = (this.http?.address() as { port: number } | null)?.port ?? port;
    logger.info('WebSocket server started', {
      host,
      port: actual,
      devices: this.devices.size,
    });
    if (this.devices.size === 0) {
      logger.warn('No authorized devices; every connection will be refused');
    }
    const lan = lanBindingWarning(host);
    if (lan) logger.warn(lan, { host, port: actual });
    return actual;
  }

  private startTimers(): void {
    this.keepalive = setInterval(() => this.sweep(), this.keepaliveMs);
    this.keepalive.unref?.();

    const agents = this.daemon.agentState;
    if (agents) {
      this.agentListener = (state) => this.broadcastAgentState(state);
      agents.on('change', this.agentListener);
    }
    const alerts = this.daemon.alerts;
    if (alerts) this.stopAlerts = alerts.on((alert) => this.broadcastAlert(alert));
    const warRooms = this.daemon.warRooms;
    if (warRooms) this.stopWarRooms = warRooms.on((view) => this.broadcastWarRoom(view));
  }

  /**
   * /relay: a client credential for this device to reach this server through
   * the relay, handed only over an authenticated connection (so only paired
   * devices can join the room). Never logged.
   */
  private sendRelayGrant(socket: DeviceSocket, id: string, deviceId: string): void {
    const grant = this.options.relay?.grantFor(deviceId);
    if (!grant) {
      this.send(socket, { id, type: 'error', payload: { message: 'The relay is not enabled or not connected on this server.', data: { status: 'refused' } } });
      return;
    }
    this.send(socket, { id, type: 'success', payload: { message: 'Relay', data: { status: 'relay', ...grant } } });
  }

  /**
   * /invite from an admin's device. The guide answered it only over a connection
   * a new teammate can never open, and never created a device for them; here the
   * token is redeemed at REDEEM_PATH, before authentication.
   */
  private sendInvite(socket: DeviceSocket, id: string, deviceId: string): void {
    const team = this.options.team;
    if (!team) {
      this.send(socket, { id, type: 'error', payload: { message: 'Team invites are not enabled on this server.', data: { status: 'refused' } } });
      return;
    }
    const result = team.createInvite(deviceId);
    if (!result.ok) {
      this.send(socket, { id, type: 'error', payload: { message: result.reason, data: { status: 'refused' } } });
      return;
    }
    const message = [
      'Invite created. It works once and expires ' + result.expiresAt + '.',
      'Your teammate adds this server in the Vigyl app and pastes the token.',
    ].join(String.fromCharCode(10));
    this.send(socket, { id, type: 'success', payload: { message, data: { status: 'invite', token: result.token, expiresAt: result.expiresAt } } });
  }

  /** The team as this device may see it: no secrets, no token hashes. */
  private teamSnapshot(team: TeamManager, deviceId: string): Record<string, unknown> {
    return {
      status: 'team',
      seats: { used: team.seatsUsed(), limit: team.seatLimit() },
      members: team.members().map((m) => ({ ...m, you: m.deviceId === deviceId })),
      pendingInvites: team.pendingInvites(),
      isAdmin: team.isAdmin(deviceId),
    };
  }

  /**
   * /server (Month 6 Day 3): who this server is, for the app's server panel.
   * Any device on the team may ask, members included, so it is built field by
   * field from live facts and carries nothing secret (see server-identity.ts).
   */
  serverInfo(): ServerInfo | undefined {
    const facts = this.daemon.serverFacts?.();
    const billing = this.daemon.billingStatus?.();
    if (!facts || !billing) return undefined;
    this.serverId ??= loadOrCreateServerId(path.join(this.options.workspaceRoot, '.vigyl'));
    const host = this.options.serverInfoHost ?? {};
    const given = this.options.interfaces?.() ?? {};
    return buildServerInfo({
      serverId: this.serverId,
      hostname: (host.hostname ?? os.hostname)(),
      platform: host.platform ?? process.platform,
      arch: host.arch ?? process.arch,
      version: facts.version,
      startedAt: facts.startedAt ?? this.createdAt,
      now: (host.now ?? Date.now)(),
      daemon: facts,
      agents: this.daemon.agentState?.state ?? IDLE_AGENT_STATE,
      interfaces: {
        telegram: given.telegram ?? NO_INTERFACES.telegram,
        slack: given.slack ?? NO_INTERFACES.slack,
        dashboard: given.dashboard ?? NO_INTERFACES.dashboard,
      },
      plan: billing,
    });
  }

  private sendServerInfo(socket: DeviceSocket, id: string): void {
    let info: ServerInfo | undefined;
    try {
      info = this.serverInfo();
    } catch (err) {
      logger.warn('Server info could not be built', { reason: err instanceof Error ? err.message : String(err) });
    }
    if (!info) {
      this.send(socket, { id, type: 'error', payload: { message: 'Server info is not available on this server.', data: { status: 'refused' } } });
      return;
    }
    this.send(socket, { id, type: 'success', payload: { message: 'Server', data: info } });
  }

  /**
   * /analyze for an authenticated device. The device id owns the history
   * entry; paths are limited to the workspace and analyze.paths by the daemon.
   */
  private async sendAnalysis(
    client: Connected,
    id: string,
    argument: string,
    onProgress: (message: string) => void,
  ): Promise<void> {
    const analyze = this.daemon.analyze?.bind(this.daemon);
    if (!analyze) {
      this.send(client.socket, { id, type: 'error', payload: { message: 'Log analysis is not available on this server.', data: { status: 'refused' } } });
      return;
    }
    const outcome = await analyze(argument, { owner: client.deviceId, onProgress });
    if (outcome.status === 'analysis') {
      this.send(client.socket, { id, type: 'success', payload: { message: outcome.text, data: { status: 'analysis', ...outcome.result } } });
      return;
    }
    if (outcome.code === 'limit_reached' && outcome.billing) {
      this.send(client.socket, { id, type: 'billing_limit', payload: { message: outcome.message, ...outcome.billing } });
    }
    this.send(client.socket, {
      id,
      type: 'error',
      payload: {
        message: outcome.message,
        data: { status: outcome.code === 'limit_reached' ? 'limit_reached' : 'refused', code: outcome.code },
      },
    });
  }

  /**
   * /investigate for an authenticated device (Month 13). The device id owns
   * the history entry and is the actor of any refusal in the audit log; the
   * result goes back as one message.
   */
  private async sendInvestigation(
    client: Connected,
    id: string,
    argument: string,
    onProgress: (message: string) => void,
  ): Promise<void> {
    const run = this.daemon.investigate?.bind(this.daemon);
    if (!run) {
      this.send(client.socket, { id, type: 'error', payload: { message: 'Investigation is not available on this server.', data: { status: 'refused' } } });
      return;
    }
    const outcome = await run(argument, { owner: client.deviceId, onProgress });
    if (outcome.status === 'investigation') {
      this.send(client.socket, { id, type: 'success', payload: { message: outcome.text, data: { status: 'investigation', ...outcome.result } } });
      return;
    }
    this.send(client.socket, {
      id,
      type: 'error',
      payload: { message: outcome.message, data: { status: outcome.code === 'limit_reached' ? 'limit_reached' : 'refused', code: outcome.code } },
    });
  }

  /**
   * /metrics (Month 7) for the app's metrics widget. The snapshot is the same
   * for every device and carries only configured names, units, numbers and
   * statuses; the daemon builds and caches it.
   */
  private async sendMetrics(socket: DeviceSocket, id: string): Promise<void> {
    const metrics = this.daemon.metrics?.bind(this.daemon);
    let outcome: MetricsOutcome;
    try {
      outcome = metrics ? await metrics() : { status: 'refused', reason: 'not_configured', message: METRICS_MESSAGES.not_configured };
    } catch (err) {
      logger.warn('Metrics could not be built', { reason: err instanceof Error ? err.message : String(err) });
      outcome = { status: 'refused', reason: 'unavailable', message: METRICS_MESSAGES.unavailable };
    }
    if (outcome.status === 'metrics') {
      this.send(socket, { id, type: 'success', payload: { message: 'Metrics', data: outcome.snapshot } });
      return;
    }
    this.send(socket, { id, type: 'error', payload: { message: outcome.message, data: { status: 'refused', reason: outcome.reason } } });
  }

  private sendAlerts(socket: DeviceSocket, id: string): void {
    const feed = this.daemon.alerts;
    if (!feed) {
      this.send(socket, { id, type: 'error', payload: { message: 'Alerts are not available on this server.', data: { status: 'refused' } } });
      return;
    }
    this.send(socket, { id, type: 'success', payload: { message: 'Alerts', data: { status: 'alerts', alerts: feed.recent() } } });
  }

  private sendFullOutput(socket: DeviceSocket, id: string, deviceId: string, requestId: string | undefined): void {
    const kept = requestId === undefined || isRequestId(requestId) ? this.fullOutputs.get(deviceId, requestId) : undefined;
    if (kept === undefined) {
      this.send(socket, {
        id,
        type: 'error',
        payload: {
          message: 'No full output kept for that request. Only the last 5 summarized results are kept, until the server restarts.',
          data: { status: 'refused' },
        },
      });
      return;
    }
    const reply = logsReplyText(kept.output);
    this.send(socket, { id, type: 'success', payload: { message: 'Full output', data: { status: 'logs', id: kept.id, ...reply } } });
  }

  private async sendHealth(socket: DeviceSocket, id: string): Promise<void> {
    const snapshot = this.daemon.healthSnapshot?.bind(this.daemon);
    if (!snapshot) {
      this.send(socket, { id, type: 'error', payload: { message: 'Health checks are not available on this server.', data: { status: 'refused' } } });
      return;
    }
    let result: Awaited<ReturnType<NonNullable<WsDaemonLike['healthSnapshot']>>>;
    try {
      result = await snapshot();
    } catch (err) {
      logger.warn('Health snapshot failed', { reason: err instanceof Error ? err.message : String(err) });
      this.send(socket, { id, type: 'error', payload: { message: 'The health check failed on the server.', data: { status: 'refused' } } });
      return;
    }
    const { metrics, alerts } = result;
    const pct = (value: number): string => Math.round(value) + '%';
    const readings = 'CPU ' + pct(metrics.cpuPercent) + ', memory ' + pct(metrics.memoryPercent) +
      (metrics.diskPercent === undefined ? '' : ', disk ' + pct(metrics.diskPercent));
    const message = alerts.length === 0
      ? 'Healthy. ' + readings + '.'
      : alerts.length + (alerts.length === 1 ? ' problem: ' : ' problems: ') +
        alerts.slice(0, 3).map((alert) => alert.message).join('; ') + '. ' + readings + '.';
    this.send(socket, {
      id,
      type: 'success',
      payload: {
        message,
        data: {
          status: 'health',
          healthy: alerts.length === 0,
          cpuPercent: metrics.cpuPercent,
          memoryPercent: metrics.memoryPercent,
          diskPercent: metrics.diskPercent ?? null,
          problems: alerts.length,
        },
      },
    });
  }

  private sendTeam(socket: DeviceSocket, id: string, deviceId: string): void {
    const team = this.options.team;
    if (!team) {
      this.send(socket, { id, type: 'error', payload: { message: 'Teams are not enabled on this server.', data: { status: 'refused' } } });
      return;
    }
    this.send(socket, { id, type: 'success', payload: { message: 'Team', data: this.teamSnapshot(team, deviceId) } });
  }

  /**
   * Admin only. Revokes the device's credentials on disk and in the live map,
   * closes its open connections, then drops it from the team. Never the last
   * admin: that would leave nobody able to invite.
   */
  private async removeTeamMember(socket: DeviceSocket, id: string, by: string, target: string): Promise<void> {
    const team = this.options.team;
    const refuse = (text: string): void => {
      this.send(socket, { id, type: 'error', payload: { message: text, data: { status: 'refused' } } });
    };
    if (!team) return refuse('Teams are not enabled on this server.');
    if (!team.isAdmin(by)) return refuse('Only admins can remove teammates.');
    if (!team.isMember(target)) return refuse('That device is not on this team.');
    const admins = team.members().filter((m) => m.role === 'admin');
    if (team.isAdmin(target) && admins.length <= 1) return refuse('You cannot remove the last admin.');

    await revokeDevice(this.options.workspaceRoot, target, by);
    this.devices.delete(target);
    team.removeMember(target, by);
    logger.info('Team member removed', { deviceId: target, by });
    const snapshot = this.teamSnapshot(team, by);
    this.send(socket, { id, type: 'success', payload: { message: 'Removed', data: snapshot } });
    for (const [key, client] of this.clients) {
      if (client.deviceId === target) {
        client.socket.close(4001, 'Removed from the team');
        this.clients.delete(key);
      }
    }
  }

  /**
   * /oncall, /oncall add <deviceId> <startISO> <endISO>, /oncall remove <shiftId>.
   * Any member may read; only an admin device may change the schedule (the
   * local CLI is the other way, as 'owner'). The guide's HTTP route with a
   * licence header is not here: the schedule decides who may approve, so it
   * changes only over this authenticated connection.
   */
  private sendOnCall(socket: DeviceSocket, id: string, deviceId: string, words: readonly string[]): void {
    const team = this.options.team;
    const onCall = this.options.onCall;
    const refuse = (text: string): void => {
      this.send(socket, { id, type: 'error', payload: { message: text, data: { status: 'refused' } } });
    };
    if (!team || !onCall) return refuse('On-call is not enabled on this server.');
    const action = words[1]?.toLowerCase();
    const isAdmin = team.isAdmin(deviceId);
    const reply = (message: string): void => {
      this.send(socket, { id, type: 'success', payload: { message, data: onCall.snapshot(deviceId, team.isAdmin(deviceId)) } });
    };
    if (words.length === 1) return reply('On call');
    if (action === 'add' && words.length === 5) {
      if (!isAdmin) return refuse('Only admins can change the on-call schedule.');
      const result = onCall.add(words[2] ?? '', words[3] ?? '', words[4] ?? '', deviceId);
      if (!result.ok) return refuse(result.reason);
      return reply('Shift added');
    }
    if (action === 'remove' && words.length === 3) {
      if (!isAdmin) return refuse('Only admins can change the on-call schedule.');
      const result = onCall.remove(words[2] ?? '', deviceId);
      if (!result.ok) return refuse(result.reason);
      return reply('Shift removed');
    }
    refuse('Use /oncall, /oncall add <deviceId> <startISO> <endISO> or /oncall remove <shiftId>.');
  }

  /**
   * Who else may approve this device's request: the team member on call now,
   * when that is someone else. Undefined (the old behaviour) without a team or
   * schedule, for a requester who is not on the team, or with nobody on call.
   */
  private onCallRouting(requester: string): { deviceId: string; requestedBy: string; delegates: ApprovalDelegate[] } | undefined {
    const team = this.options.team;
    const onCall = this.options.onCall;
    if (!team || !onCall) return undefined;
    try {
      const members = team.members();
      const me = members.find((member) => member.deviceId === requester);
      if (!me) return undefined;
      const shift = onCall.current();
      if (!shift || shift.deviceId === requester) return undefined;
      if (!members.some((member) => member.deviceId === shift.deviceId)) return undefined;
      const target = shift.deviceId;
      return {
        deviceId: target,
        requestedBy: me.name,
        // Checked again at claim time: a teammate removed after the request was
        // made must not be able to approve it.
        delegates: [{ owner: target, stillAllowed: () => team.isMember(target) }],
      };
    } catch (err) {
      logger.warn('On-call routing failed; the approval stays with the requester', {
        reason: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * Is this one of the machine owner's own devices: on file, and not a
   * teammate's? run.ts syncs the devices the owner added into the team as
   * admins; a teammate who redeemed an invite is a `member`, and is not one.
   * Read again from the file each time (unless a test supplied the map), so
   * a device revoked while the daemon runs stops counting at once.
   */
  private isOwnerDevice(deviceId: string): boolean {
    if (!this.devices.has(deviceId)) return false;
    if (this.options.devices === undefined && !loadDevices(this.options.workspaceRoot).has(deviceId)) return false;
    const team = this.options.team;
    if (team === undefined) return true;
    try {
      return !team.isMember(deviceId) || team.isAdmin(deviceId);
    } catch {
      return false;
    }
  }

  /**
   * The owner's devices as approval delegates (daemon.setAppApprovalRoute).
   * Each is checked again when it acts: a device revoked or put on the team
   * after the request cannot claim it.
   */
  /** The address each device last connected from directly (not through the relay). */
  deviceAddresses(): string[] {
    return [...this.lastAddresses.values()];
  }

  appApprovers(): ApprovalDelegate[] {
    return [...this.devices.keys()]
      .filter((deviceId) => this.isOwnerDevice(deviceId))
      .map((deviceId) => ({ owner: deviceId, stillAllowed: () => this.isOwnerDevice(deviceId) }));
  }

  /**
   * Show an approval a chat could only deny on the owner's devices: the same
   * hitl_request frame an on-call copy uses (onCall plus requestedBy, which
   * the app already draws as a request from someone else). The app answers
   * with its ordinary approve frame, so the device's HMAC session and the
   * approval store's owner check (the device must be a delegate) decide, as
   * for any other approval. Kept until it expires, and sent again to an owner
   * device that connects while it is still pending.
   */
  pushApproval(result: ApprovalRequiredResult, requestedBy: string): void {
    const now = Date.now();
    for (const [id, entry] of this.pushedApprovals) if (entry.expiresAt <= now) this.pushedApprovals.delete(id);
    const base = toEvent('approval:' + result.approvalId, result);
    const event: ServerEvent = { ...base, payload: { ...base.payload, onCall: true, requestedBy: requesterLabel(requestedBy) } };
    this.pushedApprovals.set(result.approvalId, { event, expiresAt: result.expiresAt });
    let delivered = 0;
    for (const client of this.clients.values()) {
      if (!this.isOwnerDevice(client.deviceId)) continue;
      this.send(client.socket, event);
      delivered++;
    }
    logger.info('Approval sent to the app', { approvalId: result.approvalId, requestedBy: requesterLabel(requestedBy), connected: delivered });
  }

  /** Pushed approvals still pending, for an owner device that has just connected. */
  private replayPushedApprovals(client: Connected): void {
    if (this.pushedApprovals.size === 0 || !this.isOwnerDevice(client.deviceId)) return;
    const now = Date.now();
    for (const [id, entry] of this.pushedApprovals) {
      const pending = this.daemon.approvalRisk === undefined || this.daemon.approvalRisk(id) !== undefined;
      if (entry.expiresAt <= now || !pending) {
        this.pushedApprovals.delete(id);
        continue;
      }
      this.send(client.socket, entry.event);
    }
  }

  /** The requester's hitl_request, copied to the on-call device's open connections only. */
  private forwardToOnCall(event: ServerEvent, routing: { deviceId: string; requestedBy: string }): void {
    const copy: ServerEvent = { ...event, payload: { ...event.payload, onCall: true, requestedBy: routing.requestedBy } };
    let delivered = 0;
    for (const client of this.clients.values()) {
      if (client.deviceId !== routing.deviceId) continue;
      this.send(client.socket, copy);
      delivered++;
    }
    logger.info('Approval routed to the device on call', {
      approvalId: event.payload.approvalId,
      onCall: routing.deviceId,
      connected: delivered > 0,
    });
  }

  /** Five redemption attempts per address per ten minutes. */
  private allowRedeemAttempt(address: string): boolean {
    const now = Date.now();
    const recent = (this.redeemAttempts.get(address) ?? []).filter((t) => now - t < REDEEM_WINDOW_MS);
    if (recent.length >= MAX_REDEEMS_PER_WINDOW) {
      this.redeemAttempts.set(address, recent);
      return false;
    }
    recent.push(now);
    this.redeemAttempts.set(address, recent);
    return true;
  }

  /**
   * Plain HTTP. Only POST REDEEM_PATH is served: it must work before a device
   * has credentials. Single use and the 24 h expiry are TeamManager's; success
   * creates real HMAC credentials with addDevice and adds them to the live
   * device map, so the teammate can connect without a daemon restart. The
   * secret is returned once, never cached, never logged.
   */
  private async onHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const reply = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    const route = (request.url ?? '').split('?')[0];
    if (route !== REDEEM_PATH) {
      // Nothing else is served over plain HTTP; this is a WebSocket endpoint.
      response.writeHead(426, { 'content-type': 'text/plain' });
      response.end('Upgrade required');
      return;
    }
    if (request.method !== 'POST') return reply(405, { error: 'Use POST.' });
    const team = this.options.team;
    if (!team) return reply(404, { error: 'Team invites are not enabled on this server.' });
    if (!this.allowRedeemAttempt(request.socket.remoteAddress ?? 'unknown')) {
      return reply(429, { error: 'Too many attempts. Wait a few minutes.' });
    }

    let body: { token?: unknown; name?: unknown };
    try {
      body = JSON.parse(await readBody(request, MAX_REDEEM_BYTES)) as { token?: unknown; name?: unknown };
    } catch {
      return reply(400, { error: 'Send JSON: { token, name }.' });
    }
    if (typeof body !== 'object' || body === null || typeof body.token !== 'string' || typeof body.name !== 'string') {
      return reply(400, { error: 'Send JSON: { token, name }.' });
    }

    let created: AuthorizedDevice | undefined;
    try {
      const name = body.name;
      const result = await team.redeemInvite(body.token, name, async () => {
        created = await addDevice(this.options.workspaceRoot, name.trim(), name.trim());
        this.devices.set(created.deviceId, created);
        return { deviceId: created.deviceId };
      });
      if (!result.ok) return reply(400, { error: result.reason });
      if (!created) return reply(500, { error: 'Could not redeem the invite.' });
      logger.info('Invite redeemed', { deviceId: created.deviceId });
      return reply(200, { deviceId: created.deviceId, secret: created.secret });
    } catch {
      logger.warn('Invite redemption failed');
      return reply(500, { error: 'Could not redeem the invite.' });
    }
  }

  async stop(): Promise<void> {
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = undefined;
    if (this.agentListener) this.daemon.agentState?.off('change', this.agentListener);
    this.agentListener = undefined;
    this.stopAlerts?.();
    this.stopAlerts = undefined;
    this.stopWarRooms?.();
    this.stopWarRooms = undefined;
    this.alertLimiter.reset();
    for (const client of this.clients.values()) client.socket.close(1001, 'Server stopping');
    this.clients.clear();

    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      if (!this.http) return resolve();
      this.http.close(() => resolve());
    });
    this.http = undefined;
    this.wss = undefined;
  }

  private onConnection(socket: DeviceSocket, request: IncomingMessage): void {
    const auth = authenticate(request.headers as AuthHeaders, this.devices, this.nonces);

    if (!auth.ok) {
      // The client is told nothing beyond "no". The reason is logged for the
      // operator, not returned to whoever is knocking.
      logger.warn('WebSocket connection refused', {
        failure: auth.failure,
        remote: request.socket.remoteAddress,
      });
      socket.close(4001, 'Unauthorized');
      return;
    }
    const remote = request.socket.remoteAddress;
    if (typeof remote === 'string' && remote !== '') this.lastAddresses.set(auth.device.deviceId, remote);
    this.admit(socket as unknown as DeviceSocket, auth.device, false);
  }

  /**
   * A phone arriving through the relay (Month 10). The same `authenticate`,
   * device map and nonce cache as a direct connection; the relay's claim of
   * who the phone is (its client credential's subject) must match the device
   * that signed. `beforeAdmit` runs after the device is proven and before
   * hello is sent: the channel derives its keys there, so hello is the first
   * sealed frame.
   */
  admitRelayed(
    socket: DeviceSocket,
    headers: AuthHeaders,
    options: { expectedDeviceId: string; remote: string; beforeAdmit: (device: AuthorizedDevice) => void },
  ): boolean {
    const auth = authenticate(headers, this.devices, this.nonces);
    if (!auth.ok || auth.device.deviceId !== options.expectedDeviceId) {
      logger.warn('Relayed connection refused', {
        failure: auth.ok ? 'credential_for_other_device' : auth.failure,
        remote: options.remote,
      });
      socket.close(4001, 'Unauthorized');
      return false;
    }
    options.beforeAdmit(auth.device);
    this.admit(socket, auth.device, true);
    return true;
  }

  private admit(socket: DeviceSocket, device: AuthorizedDevice, relayed: boolean): void {
    const auth = { device };
    const key = `${auth.device.deviceId}:${Date.now()}:${randomBytes(4).toString('hex')}`;
    const client: Connected = {
      socket,
      deviceId: auth.device.deviceId,
      connectedAt: Date.now(),
      alive: true,
      relayed,
    };
    this.clients.set(key, client);

    logger.info('Device connected', { deviceId: auth.device.deviceId, label: auth.device.label });
    this.options.team?.touch(auth.device.deviceId);
    this.send(socket, {
      id: 'system',
      type: 'hello',
      payload: {
        message: 'Connected to the Vigyl daemon',
        serverTime: Date.now(),
        features: [
          ...(this.daemon.alerts ? ['alerts'] : []),
          ...MOBILE_FEATURES,
          ...(this.daemon.healthSnapshot ? ['health'] : []),
          ...(this.options.inbox ? ['inbox'] : []),
          ...(this.options.images ? ['images'] : []),
          // Feature 164: through the relay a frame is capped at 256 KB, so images are too (the app checks first).
          ...(this.options.images && relayed ? [FEATURE_IMAGES_RELAY] : []),
          ...(this.options.panels ? ['panels'] : []),
        ],
      },
    });
    // The pipeline screen starts from the truth, not from "all idle": a device
    // that connects mid-command sees what is running now.
    const agents = this.daemon.agentState;
    if (agents) this.send(socket, agentStateEvent(agents.state, agents.mcpProgress));
    this.replayPushedApprovals(client);

    socket.on('pong', () => {
      client.alive = true;
    });
    socket.on('message', (data: unknown) => void this.onMessage(client, String(data)));
    socket.on('close', () => {
      this.clients.delete(key);
      logger.info('Device disconnected', { deviceId: auth.device.deviceId });
    });
    socket.on('error', (error: Error) => {
      logger.warn('WebSocket error', { deviceId: auth.device.deviceId, error: error.message });
    });
  }

  private async onMessage(client: Connected, raw: string): Promise<void> {
    const { message, reason } = parseClientMessage(raw, { allowImage: this.options.images !== undefined });
    if (!message) {
      this.send(client.socket, {
        id: 'unknown',
        type: 'error',
        payload: { message: `Could not read that message: ${reason}` },
      });
      return;
    }

    if (message.type === 'pong') {
      client.alive = true;
      return;
    }

    const onProgress = (text: string): void => {
      this.send(client.socket, { id: message.id, type: 'progress', payload: { message: text } });
    };

    // The device id is the approval owner, so one device cannot approve
    // another device's request — the same rule Telegram chats get.
    const owner = { owner: client.deviceId };

    try {
      // Part 3 (164): an image is read and diagnosed, never run. It never reaches the command runner.
      if (message.type === 'command' && message.payload.image !== undefined) {
        await this.sendImageDiagnosis(client, message.id, message.payload.image, message.payload.text);
        return;
      }
      // Part 3 (167): the inbox is a view; its Approve and Deny are the ordinary frames below.
      if (message.type === 'inbox' || (message.type === 'command' && (message.payload.text ?? '').trim().toLowerCase() === '/inbox')) {
        this.sendInbox(client.socket, message.id, client.deviceId, message.type === 'inbox' ? 'inbox' : 'success');
        return;
      }
      if (message.type === 'command' && this.options.panels !== undefined && PANEL_COMMAND.test((message.payload.text ?? '').trim())) {
        await this.sendPanel(client.socket, message.id, (message.payload.text ?? '').trim());
        return;
      }
      if (message.type === 'command' && (message.payload.text ?? '').trim().toLowerCase() === '/invite') {
        this.sendInvite(client.socket, message.id, client.deviceId);
        return;
      }
      // Answered here like /team: no command runner, history, billing count or model.
      if (message.type === 'command' && (message.payload.text ?? '').trim().toLowerCase() === '/server') {
        this.sendServerInfo(client.socket, message.id);
        return;
      }

      // The relay credential (Month 10): answered here, never by the command runner.
      if (message.type === 'command' && (message.payload.text ?? '').trim().toLowerCase() === '/relay') {
        this.sendRelayGrant(client.socket, message.id, client.deviceId);
        return;
      }

      // Team state for the app (Days 17-18): answered here, never by the
      // daemon, so these never reach the command runner or its history.
      const words = message.type === 'command' ? (message.payload.text ?? '').trim().split(' ').filter(Boolean) : [];
      if (words[0]?.toLowerCase() === '/billing' && words.length === 1) {
        const status = this.daemon.billingStatus?.();
        if (status) this.send(client.socket, { id: message.id, type: 'success', payload: { message: 'Billing', data: { status: 'billing', ...status } } });
        else this.send(client.socket, { id: message.id, type: 'error', payload: { message: 'Billing is not available on this server.', data: { status: 'refused' } } });
        return;
      }
      if (words[0]?.toLowerCase() === '/team' && words.length === 1) {
        this.sendTeam(client.socket, message.id, client.deviceId);
        return;
      }
      // Log analysis (Month 7): answered here like /team, outside the command
      // runner and its log; the daemon records it in this device's history.
      if (words[0]?.toLowerCase() === '/analyze') {
        await this.sendAnalysis(client, message.id, (message.payload.text ?? '').trim().slice(words[0].length), onProgress);
        return;
      }
      // Investigation (Month 13): the same, read-only by construction (read-only.ts).
      if (words[0]?.toLowerCase() === '/investigate') {
        await this.sendInvestigation(client, message.id, (message.payload.text ?? '').trim().slice(words[0].length), onProgress);
        return;
      }
      if (words[0]?.toLowerCase() === '/team' && words[1]?.toLowerCase() === 'remove' && words.length === 3) {
        await this.removeTeamMember(client.socket, message.id, client.deviceId, words[2] ?? '');
        return;
      }
      // Metrics (Month 7): answered here like /server: no command runner,
      // history, billing count or model call.
      if (words[0]?.toLowerCase() === '/metrics' && words.length === 1) {
        await this.sendMetrics(client.socket, message.id);
        return;
      }
      // Recent alerts for a phone that connected late: answered here like
      // /server, outside the command runner, its history and billing.
      if (words[0]?.toLowerCase() === '/alerts' && words.length === 1) {
        this.sendAlerts(client.socket, message.id);
        return;
      }
      // On-call (Month 7): answered here like /team, outside the command log.
      if (words[0]?.toLowerCase() === '/oncall') {
        this.sendOnCall(client.socket, message.id, client.deviceId, words);
        return;
      }
      // Part 2 (feature 71): the full output behind a summarized result, this
      // device's own only. Answered here: no runner, history, billing or model.
      if (words[0]?.toLowerCase() === '/logs' && words.length <= 2) {
        this.sendFullOutput(client.socket, message.id, client.deviceId, words[1]);
        return;
      }
      // Part 2 (feature 68): "is production healthy?" from a phone shortcut. Read only.
      if (words[0]?.toLowerCase() === '/health' && words.length === 1) {
        await this.sendHealth(client.socket, message.id);
        return;
      }

      if (message.type === 'command') {
        // Decided before the request is made, so the approval it may create
        // carries the on-call device as a second owner from the start.
        const routing = this.onCallRouting(client.deviceId);
        const result = await this.daemon.handleCommand(
          message.payload.text ?? '',
          onProgress,
          routing === undefined ? owner : { ...owner, delegates: routing.delegates },
        );
        const limited = result as { status?: unknown; message?: unknown; billing?: BillingStatus };
        if (limited.status === 'limit_reached' && limited.billing) {
          this.send(client.socket, {
            id: message.id,
            type: 'billing_limit',
            payload: { message: String(limited.message ?? 'Free tier limit reached.'), ...limited.billing },
          });
        }
        let event = toEvent(message.id, result);
        if (message.payload.low_bandwidth === true) {
          const summarized = applyLowBandwidth(event);
          event = summarized.event;
          if (summarized.full !== undefined) this.fullOutputs.put(client.deviceId, message.id, summarized.full);
        }
        this.send(client.socket, event);
        if (routing !== undefined && event.type === 'hitl_request') this.forwardToOnCall(event, routing);
        return;
      }

      if (message.type === 'approve') {
        const totp = message.payload.totp;
        const result = await this.daemon.approve(message.payload.approvalId ?? '', onProgress, totp === undefined ? owner : { ...owner, stepUp: { totp } });
        this.send(client.socket, toEvent(message.id, result));
        return;
      }

      const denied = this.daemon.deny(message.payload.approvalId ?? '', owner);
      this.send(client.socket, {
        id: message.id,
        type: denied ? 'success' : 'error',
        payload: { message: denied ? 'Denied.' : 'That approval is not waiting any more.' },
      });
    } catch (error) {
      logger.warn('WebSocket command failed', {
        deviceId: client.deviceId,
        error: (error as Error).message,
      });
      this.send(client.socket, {
        id: message.id,
        type: 'error',
        payload: { message: (error as Error).message },
      });
    }
  }

  /** The inbox as this device may see it (inbox.ts): its own approvals and the summaries it may read. */
  inboxFor(deviceId: string): InboxItem[] | undefined {
    const inbox = this.options.inbox;
    if (inbox === undefined) return undefined;
    return buildInbox(inbox.sources, deviceId, {
      ...(inbox.maxItems === undefined ? {} : { maxItems: inbox.maxItems }),
      ...(inbox.summaryDays === undefined ? {} : { summaryDays: inbox.summaryDays }),
    });
  }

  /** As an `inbox` event for the inbox frame, as a `success` for /inbox (what the app's one-shot requests wait for). */
  private sendInbox(socket: DeviceSocket, id: string, deviceId: string, type: 'inbox' | 'success'): void {
    let items: InboxItem[] | undefined;
    try {
      items = this.inboxFor(deviceId);
    } catch (err) {
      logger.warn('Inbox could not be built', { reason: err instanceof Error ? err.message : String(err) });
      this.send(socket, { id, type: 'error', payload: { message: 'The inbox could not be built on the server.', data: { status: 'refused' } } });
      return;
    }
    if (items === undefined) {
      this.send(socket, { id, type: 'error', payload: { message: 'The inbox is not enabled on this server.', data: { status: 'refused' } } });
      return;
    }
    this.send(socket, { id, type, payload: { message: inboxText(items), data: { status: 'inbox', items } } });
  }

  private async sendImageDiagnosis(client: Connected, id: string, input: ImageInput, note: string | undefined): Promise<void> {
    const refuse = (message: string): void => {
      this.send(client.socket, { id, type: 'error', payload: { message, data: { status: 'refused' } } });
    };
    const images = this.options.images;
    if (images === undefined) return refuse('Images are not enabled on this server (images.enabled).');
    // An older app that ignores images_relay: still refused with a reason, never half-read.
    if (client.relayed && typeof input.data === 'string' && input.data.length > maxBase64Chars(RELAY_MAX_IMAGE_BYTES)) {
      return refuse(relayImageRefusal());
    }
    const checked = checkImage(input, images.maxBytes);
    if (!checked.ok) return refuse(checked.reason);
    let result: ImageDiagnosis;
    try {
      result = await images.diagnose(checked.image, note === '' ? undefined : note, client.deviceId);
    } catch (err) {
      logger.warn('Image diagnosis failed', { deviceId: client.deviceId, reason: err instanceof Error ? err.message : String(err) });
      return refuse(err instanceof Error ? err.message.slice(0, 300) : 'The image could not be read.');
    }
    // A tool_result, like any read: the suggested checks are data, not commands.
    this.send(client.socket, {
      id,
      type: 'success',
      payload: { message: diagnosisText(result), data: { status: 'tool_result', tool: 'image_diagnosis', ...result } },
    });
  }

  private async sendPanel(socket: DeviceSocket, id: string, text: string): Promise<void> {
    const panels = this.options.panels;
    if (panels === undefined) return;
    const words = text.split(' ').filter(Boolean);
    const verb = words[0]?.toLowerCase();
    try {
      if (verb === '/panels' && words.length === 1) {
        const list = panels.list().map((spec) => ({ id: spec.id, title: spec.title, createdAt: spec.createdAt }));
        const message = list.length === 0 ? 'No saved panels.' : list.map((p) => p.title + ' (' + p.id + ')').join(String.fromCharCode(10));
        this.send(socket, { id, type: 'success', payload: { message, data: { status: 'tool_result', tool: 'panels', panels: list } } });
        return;
      }
      const outcome = verb === '/panel' && words[1]?.toLowerCase() === 'show' && words.length === 3
        ? await panels.show(words[2] ?? '')
        : await panels.create(text.slice((words[0] ?? '').length).trim());
      if (outcome.status === 'refused') {
        this.send(socket, { id, type: 'error', payload: { message: outcome.message, data: { status: 'refused' } } });
        return;
      }
      this.send(socket, {
        id,
        type: 'success',
        payload: { message: outcome.text, data: { status: 'tool_result', tool: 'panel', spec: outcome.spec, panels: outcome.resolved, refused: outcome.refused } },
      });
    } catch (err) {
      logger.warn('Panel failed', { reason: err instanceof Error ? err.message : String(err) });
      this.send(socket, { id, type: 'error', payload: { message: err instanceof Error ? err.message.slice(0, 300) : 'The panel failed.', data: { status: 'refused' } } });
    }
  }

  /** Send the agents' state to every connected device. */
  broadcastAgentState(state: Readonly<AgentState>): void {
    const event = agentStateEvent(state, this.daemon.agentState?.mcpProgress);
    for (const client of this.clients.values()) this.send(client.socket, event);
  }

  /**
   * One alert to every authenticated device on file (the owner's and the
   * team's), each capped at 20 a minute with one summary for the rest. Only
   * `clients` is used: a socket that has not authenticated is never in it.
   */
  broadcastAlert(alert: AlertRecord): void {
    const byDevice = new Map<string, Connected[]>();
    for (const client of this.clients.values()) {
      // Removed or revoked since it connected: no more alerts.
      if (!this.devices.has(client.deviceId)) continue;
      const list = byDevice.get(client.deviceId) ?? [];
      list.push(client);
      byDevice.set(client.deviceId, list);
    }
    for (const deviceId of byDevice.keys()) {
      this.alertLimiter.offer(deviceId, alert, (event) => {
        // Looked up again at delivery: a held-back summary goes out later,
        // to whichever of this device's sockets are open then.
        for (const client of this.clients.values()) {
          if (client.deviceId === deviceId && this.devices.has(deviceId)) this.send(client.socket, event);
        }
      });
    }
  }

  /**
   * A war room's view to every authenticated device still on file (the
   * owner's and the team's). Only `clients` is used, so a socket that has
   * not authenticated never gets one.
   */
  broadcastWarRoom(view: WarRoomView): void {
    const event: WarRoomEvent = { id: 'warroom', type: 'warroom', payload: view };
    for (const client of this.clients.values()) {
      if (!this.devices.has(client.deviceId)) continue;
      this.send(client.socket, event);
    }
  }

  /** Ping everyone; drop anyone who did not answer the last one. */
  private sweep(): void {
    for (const [key, client] of this.clients) {
      if (!client.alive) {
        logger.info('Dropping an unresponsive device', { deviceId: client.deviceId });
        client.socket.terminate();
        this.clients.delete(key);
        continue;
      }
      client.alive = false;
      try {
        client.socket.ping();
        this.send(client.socket, { id: 'ping', type: 'ping', payload: {} });
      } catch {
        this.clients.delete(key);
      }
    }
  }

  private send(socket: DeviceSocket, event: ServerEvent | AgentStateEvent | AlertEvent | WarRoomEvent): void {
    // 1 === OPEN. Checked numerically so this file does not need the ws import
    // at module load.
    if (socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify(event));
    } catch (error) {
      // One broken socket must not stop a broadcast to the others.
      logger.warn('WebSocket send failed', { error: (error as Error).message });
    }
  }
}

/**
 * The app accepts requestedBy only as a short printable name (isOnCallName in
 * the app): control and format characters are dropped and it is capped.
 */
function requesterLabel(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029) continue;
    out += char;
  }
  const trimmed = [...out.trim()].slice(0, 64).join('').trim();
  return trimmed === '' ? 'a chat' : trimmed;
}

export function agentStateEvent(state: Readonly<AgentState>, progress?: readonly McpProgressEntry[]): AgentStateEvent {
  return {
    id: 'agent_state',
    type: 'agent_state',
    payload: {
      supervisor: state.supervisor,
      machinePeer: state.machinePeer,
      monitor: state.monitor,
      mcpGuy: state.mcpGuy,
      ...(progress !== undefined && progress.length > 0 ? { mcpProgress: progress.map((entry) => ({ ...entry })) } : {}),
    },
  };
}

/**
 * Turn a daemon result into an event.
 *
 * An approval becomes `hitl_request` with everything the app needs to draw the
 * two buttons, which is the reason this interface exists at all.
 */
export function toEvent(id: string, result: unknown): ServerEvent {
  const event = toEventUntraced(id, result);
  const traceId = ((result ?? {}) as Record<string, unknown>)['traceId'];
  return typeof traceId === 'string' ? { ...event, payload: { ...event.payload, traceId } } : event;
}

function toEventUntraced(id: string, result: unknown): ServerEvent {
  const value = (result ?? {}) as Record<string, unknown>;

  switch (value.status) {
    case 'approval_required':
      return {
        id,
        type: 'hitl_request',
        payload: {
          message: String(value.description ?? 'This needs your approval.'),
          approvalId: String(value.approvalId ?? ''),
          reasons: Array.isArray(value.reasons) ? (value.reasons as string[]) : [],
          ...(typeof value.expiresAt === 'number' ? { expiresAt: value.expiresAt } : {}),
          ...(typeof value.description === 'string' ? { description: value.description } : {}),
          ...(typeof value.command === 'string' && value.command !== '' ? { command: value.command } : {}),
          ...(stepUpOf(value.stepUp) === undefined ? {} : { stepUp: stepUpOf(value.stepUp) }),
        },
      };

    case 'completed':
      return {
        id,
        type: 'success',
        payload: { message: String(value.description ?? 'Done.'), data: value },
      };

    case 'tool_result':
      return {
        id,
        type: value.isError === true ? 'error' : 'success',
        payload: { message: String(value.text ?? ''), data: value },
      };

    case 'limit_reached':
      return {
        id,
        type: 'error',
        payload: { message: String(value.message ?? 'Free tier limit reached.'), data: { status: 'limit_reached' } },
      };

    case 'failed':
    case 'rejected':
    case 'busy':
    case 'error':
      return {
        id,
        type: 'error',
        payload: {
          message: String(value.reason ?? value.description ?? 'That did not work.'),
          data: value,
        },
      };

    default:
      return { id, type: 'success', payload: { message: 'Done.', data: value } };
  }
}
