/**
 * The daemon's side of the hosted relay (Month 10).
 *
 * A daemon behind NAT cannot be reached by the phone, so it dials OUT to the
 * relay and the phone meets it there. What the guide got wrong, and what is
 * here instead:
 *
 * - **Nothing was encrypted.** The guide said the relay "forwards encrypted
 *   frames"; it forwarded plaintext. Here every frame between the app and the
 *   daemon is an AES-256-GCM envelope (e2e.ts) keyed from the device secret,
 *   which the relay never sees. The HMAC handshake travels through the relay
 *   unchanged and is checked by the same `authenticate` as a direct one.
 * - **Tokens in the query string** (`?room=&token=`) end up in proxy and
 *   access logs. Credentials go in the Authorization header here; the relay
 *   refuses any URL with a query string.
 * - **One RELAY_SECRET signed every token**, daemon and phone alike, so any
 *   holder could mint either. Here the billing server signs only server
 *   credentials (with RELAY_SIGNING_KEY), and the phones' client credentials
 *   are Ed25519-signed by this daemon's own room key, whose public half the
 *   billing server binds into the server credential. The relay can check a
 *   client credential but cannot mint one, and one room's key opens no other.
 *
 * Relay clients are served by the SAME VigylWebSocketServer handlers as direct
 * ones (`admitRelayed`): device auth, owners and approvals are unchanged.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as edSign, type KeyObject } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { logger } from './logger';
import {
  E2ESession,
  E2EError,
  e2eInitFrame,
  makeServerNonce,
} from './e2e';
import {
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  type AuthHeaders,
  type AuthorizedDevice,
  type DeviceSocket,
} from './ws-server';

/** The relay serves one WebSocket path. */
export const RELAY_PATH = '/connect';
/** Matches the relay's frame cap; a larger frame would close the whole room. */
export const RELAY_MAX_FRAME_BYTES = 256 * 1024;
export const RELAY_KEY_FILE = 'relay-key.pem';
export const RELAY_STATE_FILE = 'relay-state.json';
/** Phones keep a client credential this long; every connection hands them a fresh one. */
export const CLIENT_CREDENTIAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const AUTH_TIMEOUT_MS = 15_000;
const MAX_CHANNELS = 64;

const ROOM_PATTERN = new RegExp('^[A-Za-z0-9_-]{8,64}$');
const CREDENTIAL_PATTERN = new RegExp('^[A-Za-z0-9_-]{16,2048}[.][A-Za-z0-9_-]{16,256}$');

export function isRoomId(value: unknown): value is string {
  return typeof value === 'string' && ROOM_PATTERN.test(value);
}

export function isCredentialShape(value: unknown): value is string {
  return typeof value === 'string' && CREDENTIAL_PATTERN.test(value);
}

/**
 * The relay URL as configured, or a reason it is refused: wss:// only, except
 * ws://127.0.0.1 for a relay on this machine (tests, a local run). An origin
 * only: no path, query, fragment or credentials.
 */
export function relayUrlProblem(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'is not a URL';
  }
  if (url.username || url.password) return 'must not contain credentials';
  if (url.search || url.hash) return 'must not have a query string or fragment';
  if (url.pathname !== '/' && url.pathname !== '') return 'must be an origin only, e.g. wss://relay.vigyl.dev';
  if (url.protocol === 'wss:') return undefined;
  if (url.protocol === 'ws:' && url.hostname === '127.0.0.1') return undefined;
  return 'must use wss:// (plain ws:// only to 127.0.0.1)';
}

export function relayConnectUrl(value: string): string {
  return new URL(value).origin + RELAY_PATH;
}

// ---------------------------------------------------------------------------
// The room key and client credentials
// ---------------------------------------------------------------------------

export interface RelayKey {
  privateKey: KeyObject;
  /** The raw 32-byte Ed25519 public key, base64url: what the billing server binds. */
  publicKey: string;
}

export function relayKeyPath(stateDir: string): string {
  return path.join(stateDir, RELAY_KEY_FILE);
}

function rawPublicKey(key: KeyObject): string {
  const jwk = createPublicKey(key).export({ format: 'jwk' }) as { x?: string };
  if (typeof jwk.x !== 'string') throw new Error('Ed25519 public key has no x');
  return jwk.x;
}

/** This daemon's room key, made on first use and kept owner-only. */
export function loadOrCreateRelayKey(stateDir: string): RelayKey {
  const file = relayKeyPath(stateDir);
  try {
    const privateKey = createPrivateKey(fs.readFileSync(file, 'utf8'));
    if (privateKey.asymmetricKeyType === 'ed25519') {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        // Best effort, as for the other state files.
      }
      return { privateKey, publicKey: rawPublicKey(privateKey) };
    }
    logger.warn('Relay key file is not an Ed25519 key; replacing it');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn('Relay key file could not be read; replacing it');
    }
  }
  const { privateKey } = generateKeyPairSync('ed25519');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }) as string, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return { privateKey, publicKey: rawPublicKey(privateKey) };
}

/** Domain separation: a client signature can never pass as anything else. */
export const CLIENT_SIGNING_PREFIX = 'vigyl-relay-client.';

export interface ClientCredentialClaims {
  v: 1;
  room: string;
  role: 'client';
  /** The device this credential was handed to. */
  sub: string;
  /** Expiry, seconds since the epoch. */
  exp: number;
}

export interface RelayGrant {
  /** The relay's base URL, as configured. */
  url: string;
  /** The room the phone joins: the relay's server id for this daemon. */
  serverId: string;
  credential: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

export function mintClientCredential(
  key: RelayKey,
  room: string,
  deviceId: string,
  options: { ttlMs?: number; now?: number } = {},
): { credential: string; expiresAt: number } {
  const now = options.now ?? Date.now();
  const expiresAt = now + (options.ttlMs ?? CLIENT_CREDENTIAL_TTL_MS);
  const claims: ClientCredentialClaims = { v: 1, room, role: 'client', sub: deviceId, exp: Math.floor(expiresAt / 1000) };
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signature = edSign(null, Buffer.from(CLIENT_SIGNING_PREFIX + payload, 'utf8'), key.privateKey).toString('base64url');
  return { credential: payload + '.' + signature, expiresAt: claims.exp * 1000 };
}

// ---------------------------------------------------------------------------
// Server credentials from the billing server
// ---------------------------------------------------------------------------

export interface ServerCredential {
  credential: string;
  room: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

export type ServerCredentialSource = () => Promise<ServerCredential>;

export class RelayCredentialError extends Error {
  constructor(message: string, readonly permanent: boolean) {
    super(message);
    this.name = 'RelayCredentialError';
  }
}

export function parseServerCredential(value: unknown): ServerCredential | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const reply = value as Record<string, unknown>;
  if (!isCredentialShape(reply['credential']) || !isRoomId(reply['room'])) return undefined;
  const expiresAt = reply['expiresAt'];
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return undefined;
  return { credential: reply['credential'], room: reply['room'], expiresAt };
}

export interface BillingCredentialOptions {
  billingUrl: string;
  /** Where license.key lives (the BillingManager's state dir). */
  stateDir: string;
  serverId: string;
  clientKey: string;
  fetch?: typeof fetch;
}

/**
 * POST /relay/credential with this daemon's licence key. The key goes in the
 * body over TLS (billing.url is https, or http only to localhost), never in a
 * URL. Read from disk on every call so `vigyl license activate` needs no restart.
 */
export function billingCredentialSource(options: BillingCredentialOptions): ServerCredentialSource {
  const request = options.fetch ?? fetch;
  return async () => {
    let key: string;
    try {
      key = fs.readFileSync(path.join(options.stateDir, 'license.key'), 'utf8').trim();
    } catch {
      throw new RelayCredentialError('No licence key: the relay needs a paid plan (vigyl license activate <key>).', true);
    }
    let reply: Response;
    try {
      reply = await request(options.billingUrl + '/relay/credential', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, serverId: options.serverId, clientKey: options.clientKey }),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
    } catch {
      // No exception text: some clients include the request body in it.
      throw new RelayCredentialError('The billing server could not be reached.', false);
    }
    if (reply.status === 404) throw new RelayCredentialError('The billing server does not offer the relay.', true);
    if (reply.status === 403 || reply.status === 400) {
      throw new RelayCredentialError('The licence was refused for the relay (expired or invalid).', true);
    }
    if (!reply.ok) throw new RelayCredentialError('The billing server answered ' + reply.status + '.', false);
    let data: unknown;
    try {
      data = await reply.json();
    } catch {
      throw new RelayCredentialError('The billing server sent an unreadable reply.', false);
    }
    const parsed = parseServerCredential(data);
    if (!parsed) throw new RelayCredentialError('The billing server sent an unreadable reply.', false);
    return parsed;
  };
}

// ---------------------------------------------------------------------------
// The relay wire protocol (daemon <-> relay). Kept in step with packages/relay.
// ---------------------------------------------------------------------------

/** From the relay to the daemon. */
export type RelayToServer =
  | { t: 'ready'; room: string }
  | { t: 'open'; c: string; sub: string }
  | { t: 'msg'; c: string; d: string }
  | { t: 'close'; c: string }
  | { t: 'refreshed'; exp: number };

/** From the daemon to the relay. */
export type ServerToRelay =
  | { t: 'msg'; c: string; d: string }
  | { t: 'close'; c: string; code: number }
  | { t: 'refresh'; credential: string };

const CHANNEL_PATTERN = new RegExp('^[A-Za-z0-9_-]{8,64}$');

export function parseRelayFrame(raw: string): RelayToServer | undefined {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object') return undefined;
  const t = value['t'];
  const c = value['c'];
  if (t === 'ready') return isRoomId(value['room']) ? { t, room: value['room'] } : undefined;
  if (t === 'refreshed') return typeof value['exp'] === 'number' ? { t, exp: value['exp'] } : undefined;
  if (typeof c !== 'string' || !CHANNEL_PATTERN.test(c)) return undefined;
  if (t === 'open') return typeof value['sub'] === 'string' ? { t, c, sub: value['sub'] } : undefined;
  if (t === 'msg') return typeof value['d'] === 'string' ? { t, c, d: value['d'] } : undefined;
  if (t === 'close') return { t, c };
  return undefined;
}

/** The phone's first frame through the relay: the same four handshake headers. */
export interface RelayAuthFrame {
  type: 'auth';
  headers: Record<string, string>;
}

export function parseRelayAuthFrame(raw: string): AuthHeaders | undefined {
  let value: Partial<RelayAuthFrame>;
  try {
    value = JSON.parse(raw) as Partial<RelayAuthFrame>;
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || value.type !== 'auth') return undefined;
  const headers = value.headers;
  if (headers === null || typeof headers !== 'object') return undefined;
  const out: AuthHeaders = {};
  for (const name of [HEADER_DEVICE, HEADER_SIGNATURE, HEADER_TIMESTAMP, HEADER_NONCE]) {
    const v = (headers as Record<string, unknown>)[name];
    if (typeof v !== 'string' || v.length > 256) return undefined;
    out[name] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// One phone, seen through the relay
// ---------------------------------------------------------------------------

/** What the channel needs from the WebSocket server. */
export interface RelayAdmitter {
  admitRelayed(
    socket: DeviceSocket,
    headers: AuthHeaders,
    options: { expectedDeviceId: string; remote: string; beforeAdmit: (device: AuthorizedDevice) => void },
  ): boolean;
}

type ChannelState = 'auth' | 'open' | 'closed';

/**
 * A DeviceSocket for one relayed phone. Before authentication it accepts one
 * frame, the handshake; after it, only envelopes. Anything else closes it.
 */
export class RelayChannel extends EventEmitter implements DeviceSocket {
  private state: ChannelState = 'auth';
  private session?: E2ESession;
  private readonly authTimer: NodeJS.Timeout;

  constructor(
    readonly id: string,
    private readonly sub: string,
    private readonly transport: { send(frame: ServerToRelay): boolean },
    private readonly admitter: RelayAdmitter,
    authTimeoutMs: number = AUTH_TIMEOUT_MS,
  ) {
    super();
    this.authTimer = setTimeout(() => {
      if (this.state === 'auth') this.close(4001, 'Unauthorized');
    }, authTimeoutMs);
    this.authTimer.unref?.();
  }

  get readyState(): number {
    return this.state === 'open' ? 1 : this.state === 'auth' ? 0 : 3;
  }

  /** A frame from the phone, as the relay passed it on. */
  receive(data: string): void {
    if (this.state === 'closed') return;
    if (this.state === 'auth') {
      this.authenticate(data);
      return;
    }
    let plaintext: string;
    try {
      plaintext = this.session!.open(data);
    } catch (err) {
      // A tampered, replayed or plaintext frame: this channel is not to be trusted.
      logger.warn('Relay frame refused', { reason: err instanceof E2EError ? err.reason : 'unknown' });
      this.close(4002, 'Bad frame');
      return;
    }
    this.emit('message', plaintext);
  }

  private authenticate(data: string): void {
    clearTimeout(this.authTimer);
    const headers = parseRelayAuthFrame(data);
    if (!headers) {
      this.close(4001, 'Unauthorized');
      return;
    }
    const admitted = this.admitter.admitRelayed(this, headers, {
      expectedDeviceId: this.sub,
      remote: 'relay',
      beforeAdmit: (device) => {
        const serverNonce = makeServerNonce();
        this.session = E2ESession.fromHandshake(
          {
            secret: device.secret,
            deviceId: device.deviceId,
            timestamp: String(headers[HEADER_TIMESTAMP]).trim(),
            clientNonce: String(headers[HEADER_NONCE]).trim(),
            serverNonce,
          },
          'server',
        );
        this.state = 'open';
        // The one plaintext frame after the handshake: a public nonce.
        this.transport.send({ t: 'msg', c: this.id, d: e2eInitFrame(serverNonce) });
      },
    });
    if (!admitted && this.state !== 'closed') this.close(4001, 'Unauthorized');
  }

  send(data: string): void {
    if (this.state !== 'open' || !this.session) return;
    const sealed = this.session.seal(data);
    // The JSON wrapper adds under 64 bytes; leave room for it.
    if (sealed.length + 128 > RELAY_MAX_FRAME_BYTES) {
      logger.warn('Frame too large for the relay; dropped', { bytes: sealed.length });
      return;
    }
    this.transport.send({ t: 'msg', c: this.id, d: sealed });
  }

  /** Transport-level pings are the relay's job; the app-level ping frame still flows. */
  ping(): void {
    /* nothing to do */
  }

  close(code = 1000, _reason?: string): void {
    if (this.state === 'closed') return;
    clearTimeout(this.authTimer);
    this.state = 'closed';
    this.transport.send({ t: 'close', c: this.id, code });
    this.emit('close');
  }

  terminate(): void {
    this.close(1006);
  }

  /** The relay said this phone is gone, or the relay connection dropped. */
  gone(): void {
    if (this.state === 'closed') return;
    clearTimeout(this.authTimer);
    this.state = 'closed';
    this.emit('close');
  }
}

// ---------------------------------------------------------------------------
// The connection to the relay
// ---------------------------------------------------------------------------

export type RelayConnectionState = 'stopped' | 'connecting' | 'connected' | 'waiting';

export interface RelayStatus {
  state: RelayConnectionState;
  url: string;
  room?: string;
  since: number;
  lastError?: string;
  channels: number;
}

export interface RelayClientOptions {
  /** The relay's base URL (relay.url). Checked with relayUrlProblem. */
  url: string;
  /** The workspace's .vigyl directory: the room key and the status file live here. */
  stateDir: string;
  server: RelayAdmitter;
  credentials: ServerCredentialSource;
  /** Test seam: the ws WebSocket class. */
  WebSocketImpl?: typeof import('ws').WebSocket;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  authTimeoutMs?: number;
  clientCredentialTtlMs?: number;
  /** Optional precomputed key (tests); otherwise loaded from stateDir. */
  key?: RelayKey;
}

export class RelayClient {
  private socket?: import('ws').WebSocket;
  private readonly channels = new Map<string, RelayChannel>();
  private running = false;
  private failures = 0;
  private retryTimer?: NodeJS.Timeout;
  private refreshTimer?: NodeJS.Timeout;
  private credential?: ServerCredential;
  private status: RelayStatus;
  private readonly key: RelayKey;
  private readonly WebSocketImpl?: typeof import('ws').WebSocket;

  constructor(private readonly options: RelayClientOptions) {
    const problem = relayUrlProblem(options.url);
    if (problem) throw new Error('relay.url ' + problem);
    this.key = options.key ?? loadOrCreateRelayKey(options.stateDir);
    this.WebSocketImpl = options.WebSocketImpl;
    this.status = { state: 'stopped', url: options.url, since: Date.now(), channels: 0 };
  }

  /** The public half of the room key, for the billing server. */
  get publicKey(): string {
    return this.key.publicKey;
  }

  get state(): Readonly<RelayStatus> {
    return { ...this.status, channels: this.channels.size };
  }

  /**
   * A client credential for a device on an authenticated connection (the
   * `/relay` command). Undefined until the relay has given this daemon a room.
   */
  grantFor(deviceId: string): RelayGrant | undefined {
    const room = this.credential?.room ?? this.status.room;
    if (!room) return undefined;
    const minted = mintClientCredential(this.key, room, deviceId, { ttlMs: this.options.clientCredentialTtlMs });
    return { url: this.options.url, serverId: room, credential: minted.credential, expiresAt: minted.expiresAt };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.failures = 0;
    void this.connect();
  }

  async stop(): Promise<void> {
    this.running = false;
    clearTimeout(this.retryTimer);
    clearTimeout(this.refreshTimer);
    this.dropChannels();
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      await new Promise<void>((resolve) => {
        if (socket.readyState === 3) return resolve();
        socket.once('close', () => resolve());
        socket.close(1001, 'Daemon stopping');
        setTimeout(() => {
          socket.terminate();
          resolve();
        }, 2000).unref?.();
      });
    }
    this.setStatus('stopped');
  }

  private setStatus(state: RelayConnectionState, lastError?: string): void {
    this.status = {
      state,
      url: this.options.url,
      ...(this.credential?.room ? { room: this.credential.room } : this.status.room ? { room: this.status.room } : {}),
      since: Date.now(),
      ...(lastError ? { lastError } : {}),
      channels: this.channels.size,
    };
    writeRelayState(this.options.stateDir, this.status);
  }

  private async connect(): Promise<void> {
    if (!this.running) return;
    this.setStatus('connecting');
    let credential: ServerCredential;
    try {
      credential = await this.options.credentials();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn('Relay credential refused or unavailable', { reason: message });
      this.retry(message, err instanceof RelayCredentialError && err.permanent);
      return;
    }
    if (!this.running) return;
    this.credential = credential;

    const WebSocketImpl = this.WebSocketImpl ?? (await import('ws')).WebSocket;
    if (!this.running) return;
    const socket = new WebSocketImpl(relayConnectUrl(this.options.url), {
      headers: { Authorization: 'Bearer ' + credential.credential },
      maxPayload: RELAY_MAX_FRAME_BYTES,
      handshakeTimeout: 15_000,
    });
    this.socket = socket;
    let ready = false;

    socket.on('message', (data, isBinary) => {
      if (this.socket !== socket) return;
      if (isBinary) return;
      const frame = parseRelayFrame(String(data));
      if (!frame) return;
      if (frame.t === 'ready') {
        if (frame.room !== credential.room) {
          logger.warn('Relay put this daemon in a room it did not ask for; disconnecting');
          socket.close(4003, 'Wrong room');
          return;
        }
        ready = true;
        this.failures = 0;
        logger.info('Relay connected', { url: this.options.url, room: frame.room });
        this.setStatus('connected');
        this.scheduleRefresh();
        return;
      }
      if (!ready) return;
      this.onRelayFrame(frame);
    });
    socket.on('close', (code) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      clearTimeout(this.refreshTimer);
      this.dropChannels();
      if (!this.running) return;
      const reason = code === 4001 ? 'the relay refused the credential' : 'connection closed (' + code + ')';
      logger.warn('Relay disconnected', { code });
      this.retry(reason, false);
    });
    socket.on('error', (error: Error) => {
      // close follows; only the reason is logged, never a URL with a credential (there is none).
      logger.warn('Relay connection error', { reason: error.message });
    });
  }

  private onRelayFrame(frame: RelayToServer): void {
    if (frame.t === 'open') {
      if (this.channels.size >= MAX_CHANNELS) {
        this.sendFrame({ t: 'close', c: frame.c, code: 4008 });
        return;
      }
      const channel = new RelayChannel(
        frame.c,
        frame.sub,
        { send: (f) => this.sendFrame(f) },
        this.options.server,
        this.options.authTimeoutMs,
      );
      channel.once('close', () => {
        if (this.channels.get(frame.c) === channel) this.channels.delete(frame.c);
      });
      this.channels.set(frame.c, channel);
      return;
    }
    if (frame.t === 'msg') {
      this.channels.get(frame.c)?.receive(frame.d);
      return;
    }
    if (frame.t === 'close') {
      const channel = this.channels.get(frame.c);
      this.channels.delete(frame.c);
      channel?.gone();
      return;
    }
    if (frame.t === 'refreshed') {
      logger.debug('Relay credential refreshed');
    }
  }

  private sendFrame(frame: ServerToRelay): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private dropChannels(): void {
    const channels = [...this.channels.values()];
    this.channels.clear();
    for (const channel of channels) channel.gone();
  }

  /** Refresh at two thirds of the credential's life; the relay closes us at expiry otherwise. */
  private scheduleRefresh(): void {
    clearTimeout(this.refreshTimer);
    const credential = this.credential;
    if (!credential) return;
    const remaining = credential.expiresAt - Date.now();
    const delay = Math.max(5_000, Math.floor(remaining * (2 / 3)));
    this.refreshTimer = setTimeout(() => void this.refresh(), delay);
    this.refreshTimer.unref?.();
  }

  private async refresh(): Promise<void> {
    if (!this.running || !this.socket) return;
    try {
      const next = await this.options.credentials();
      if (!this.running || !this.socket) return;
      if (next.room !== this.credential?.room) {
        // A different room means the next connection belongs elsewhere: start over.
        this.credential = next;
        this.socket.close(1000, 'Room changed');
        return;
      }
      this.credential = next;
      this.sendFrame({ t: 'refresh', credential: next.credential });
      this.scheduleRefresh();
    } catch (err) {
      logger.warn('Relay credential refresh failed; trying again in 30 s', {
        reason: err instanceof Error ? err.message : String(err),
      });
      this.refreshTimer = setTimeout(() => void this.refresh(), 30_000);
      this.refreshTimer.unref?.();
    }
  }

  private retry(reason: string, permanent: boolean): void {
    if (!this.running) return;
    const min = this.options.minBackoffMs ?? 1_000;
    const max = this.options.maxBackoffMs ?? 60_000;
    // A refused licence will not fix itself in a second; wait the longest.
    const base = permanent ? max : Math.min(max, min * 2 ** Math.min(this.failures++, 16));
    const delay = Math.round(base * (0.75 + randomBytes(1)[0]! / 510));
    this.setStatus('waiting', reason);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.connect(), delay);
    this.retryTimer.unref?.();
  }
}

// ---------------------------------------------------------------------------
// The status file `vigyl relay status` reads (no secrets in it)
// ---------------------------------------------------------------------------

export function relayStatePath(stateDir: string): string {
  return path.join(stateDir, RELAY_STATE_FILE);
}

export function writeRelayState(stateDir: string, status: RelayStatus): void {
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(relayStatePath(stateDir), JSON.stringify({ ...status, pid: process.pid }, null, 2), { mode: 0o600 });
  } catch {
    // Status is a convenience for the CLI; the relay works without it.
  }
}

export function readRelayState(stateDir: string): (RelayStatus & { pid?: number }) | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(relayStatePath(stateDir), 'utf8')) as RelayStatus & { pid?: number };
    return typeof value.state === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}
