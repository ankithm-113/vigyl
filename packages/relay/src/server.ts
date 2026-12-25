/**
 * The relay: a WebSocket broker between phones and daemons behind NAT.
 *
 * A daemon connects with role "server" and a credential from the billing
 * server; that makes it the one server of its room. A phone connects with
 * role "client" and a credential its daemon gave it; it is put in that room
 * and nowhere else. The relay then copies frames between them, and that is
 * all: every frame after the handshake is an AES-256-GCM envelope (the
 * daemon's e2e.ts) keyed from a device secret the relay never holds.
 *
 * What the relay CAN see: room ids, a device id per phone (its credential's
 * subject), connection times, frame sizes and timing, IP addresses, and the
 * handshake (device id, timestamp, nonce, an HMAC that is useless to replay).
 * What it CANNOT see: commands, output, approvals, or any key that opens them.
 *
 * Credentials travel in the Authorization header or the Sec-WebSocket-Protocol
 * header, never the URL: a request with a query string is refused outright,
 * because URLs end up in proxy and access logs. Nothing here logs a frame.
 */
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';

import { claimedRole, claimedRoom, verifyClientCredential, verifyServerCredential, type ServerClaims } from './credential';

export const RELAY_PATH = '/connect';
export const SUBPROTOCOL = 'vigyl-relay';
export const BEARER_PROTOCOL_PREFIX = 'bearer.';
export const DEFAULTS = {
  maxFrameBytes: 256 * 1024,
  maxClientsPerRoom: 16,
  maxConnectionsPerIp: 32,
  maxRooms: 10_000,
  idleMs: 10 * 60 * 1000,
  pingMs: 30_000,
} as const;

/**
 * Room the relay keeps for its own wrapper ({"t":"msg","c":...,"d":...}) when
 * it passes a phone's frame on. A phone frame bigger than maxFrameBytes minus
 * this is refused here and closes only that phone (1009), so the wrapped copy
 * can never be over the daemon's own cap, which would close the whole room
 * (feature 164: an image frame is the big one; the daemon tells a relayed
 * phone to keep images under 128 KB).
 */
export const WRAP_OVERHEAD_BYTES = 1024;
export const FRAME_TOO_LARGE_REASON = 'Frame too large for the relay';

export type RelayLog = (event: string, fields?: Record<string, string | number | boolean>) => void;

export interface RelayServerOptions {
  /** Shared with the billing server; checks server credentials only. */
  signingKey: string;
  host?: string;
  port?: number;
  maxFrameBytes?: number;
  maxClientsPerRoom?: number;
  maxConnectionsPerIp?: number;
  maxRooms?: number;
  /** A phone that sends nothing for this long is closed. */
  idleMs?: number;
  /** Transport pings; a connection that misses one is dropped. */
  pingMs?: number;
  /** Take the client address from the last X-Forwarded-For hop (behind Railway's proxy). */
  trustProxy?: boolean;
  now?: () => number;
  log?: RelayLog;
  /**
   * TEST SEAM ONLY: sees every frame the relay receives, as received. Used to
   * prove the relay never holds plaintext. Never set in production (index.ts
   * does not), and the relay itself never logs a frame.
   */
  inspect?: (from: 'server' | 'client', data: Buffer) => void;
}

interface ClientConn {
  id: string;
  socket: WebSocket;
  ip: string;
  sub: string;
  lastFrameAt: number;
  alive: boolean;
  expiry?: NodeJS.Timeout;
}

interface Room {
  id: string;
  server: WebSocket;
  serverIp: string;
  claims: ServerClaims;
  serverAlive: boolean;
  expiry?: NodeJS.Timeout;
  clients: Map<string, ClientConn>;
}

const defaultLog: RelayLog = (event, fields = {}) => {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
};

/** Long enough to tell rooms apart in a log, short of the whole id. */
function roomTag(room: string): string {
  return room.slice(0, 6);
}

function reject(socket: Duplex, status: number, text: string): void {
  socket.write('HTTP/1.1 ' + status + ' ' + text + String.fromCharCode(13, 10) + 'Connection: close' +
    String.fromCharCode(13, 10) + 'Content-Length: 0' + String.fromCharCode(13, 10, 13, 10));
  socket.destroy();
}

/** The credential from Authorization: Bearer, or the bearer.<token> subprotocol. */
export function credentialFrom(request: IncomingMessage): { token?: string; viaProtocol: boolean } {
  const auth = request.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return { token: auth.slice('Bearer '.length).trim(), viaProtocol: false };
  }
  const protocols = request.headers['sec-websocket-protocol'];
  if (typeof protocols === 'string') {
    const list = protocols.split(',').map((p) => p.trim());
    const bearer = list.find((p) => p.startsWith(BEARER_PROTOCOL_PREFIX));
    if (bearer && list.includes(SUBPROTOCOL)) return { token: bearer.slice(BEARER_PROTOCOL_PREFIX.length), viaProtocol: true };
  }
  return { viaProtocol: false };
}

export class RelayServer {
  private http?: Server;
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, Room>();
  private readonly perIp = new Map<string, number>();
  private sweeper?: NodeJS.Timeout;
  private readonly o: Required<Omit<RelayServerOptions, 'inspect' | 'host' | 'port'>> & Pick<RelayServerOptions, 'inspect' | 'host' | 'port'>;

  constructor(options: RelayServerOptions) {
    if (typeof options.signingKey !== 'string' || options.signingKey.length < 32) {
      throw new Error('RELAY_SIGNING_KEY must be at least 32 characters');
    }
    this.o = {
      maxFrameBytes: DEFAULTS.maxFrameBytes,
      maxClientsPerRoom: DEFAULTS.maxClientsPerRoom,
      maxConnectionsPerIp: DEFAULTS.maxConnectionsPerIp,
      maxRooms: DEFAULTS.maxRooms,
      idleMs: DEFAULTS.idleMs,
      pingMs: DEFAULTS.pingMs,
      trustProxy: false,
      now: Date.now,
      log: defaultLog,
      ...options,
    };
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.o.maxFrameBytes,
      // Answer the subprotocol a phone asked for, so a browser-style client
      // that carried its credential there completes the handshake.
      handleProtocols: (protocols) => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
    });
  }

  get roomCount(): number {
    return this.rooms.size;
  }

  async listen(): Promise<number> {
    if (this.http) throw new Error('Relay already listening');
    this.http = createServer((request, response) => this.onHttp(request, response));
    this.http.on('upgrade', (request, socket) => this.onUpgrade(request, socket));
    await new Promise<void>((resolve, reject) => {
      this.http!.once('error', reject);
      this.http!.listen(this.o.port ?? 8080, this.o.host ?? '0.0.0.0', () => resolve());
    });
    this.sweeper = setInterval(() => this.sweep(), this.o.pingMs);
    this.sweeper.unref?.();
    const port = (this.http.address() as { port: number }).port;
    this.o.log('relay_listening', { port });
    return port;
  }

  async close(): Promise<void> {
    clearInterval(this.sweeper);
    for (const room of this.rooms.values()) this.dropRoom(room, 1001, 'Relay stopping');
    this.rooms.clear();
    for (const socket of this.wss.clients) socket.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => (this.http ? this.http.close(() => resolve()) : resolve()));
    this.http = undefined;
  }

  /** /health says the process is up. No counts per room, no room ids. */
  private onHttp(request: IncomingMessage, response: ServerResponse): void {
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'Not found' }));
  }

  private addressOf(request: IncomingMessage): string {
    if (this.o.trustProxy) {
      const forwarded = request.headers['x-forwarded-for'];
      const hops = (typeof forwarded === 'string' ? forwarded : '').split(',').map((h) => h.trim()).filter(Boolean);
      // The proxy appends the address it saw; earlier hops are the client's to forge.
      const last = hops[hops.length - 1];
      if (last) return last;
    }
    return request.socket.remoteAddress ?? 'unknown';
  }

  private onUpgrade(request: IncomingMessage, socket: Duplex): void {
    const url = request.url ?? '';
    // Credentials in a URL end up in logs: refuse any query string at all.
    if (url.includes('?')) {
      this.o.log('refused', { reason: 'query_string' });
      return reject(socket, 400, 'Bad Request');
    }
    if (url !== RELAY_PATH) return reject(socket, 404, 'Not Found');

    const ip = this.addressOf(request);
    if ((this.perIp.get(ip) ?? 0) >= this.o.maxConnectionsPerIp) {
      this.o.log('refused', { reason: 'ip_cap' });
      return reject(socket, 429, 'Too Many Requests');
    }

    const { token } = credentialFrom(request);
    if (!token) return reject(socket, 401, 'Unauthorized');
    const now = this.o.now();
    const role = claimedRole(token);

    if (role === 'server') {
      const claims = verifyServerCredential(token, this.o.signingKey, now);
      if (!claims) {
        this.o.log('refused', { reason: 'bad_server_credential' });
        return reject(socket, 401, 'Unauthorized');
      }
      if (!this.rooms.has(claims.room) && this.rooms.size >= this.o.maxRooms) {
        this.o.log('refused', { reason: 'room_cap' });
        return reject(socket, 503, 'Service Unavailable');
      }
      this.wss.handleUpgrade(request, socket, Buffer.alloc(0), (ws) => this.acceptServer(ws, claims, ip));
      return;
    }

    if (role === 'client') {
      const roomId = claimedRoom(token);
      const room = roomId === undefined ? undefined : this.rooms.get(roomId);
      // The room's own key is the only one that can sign its clients in. No
      // server connected means no key: refused, the same as a bad credential.
      const claims = room ? verifyClientCredential(token, room.claims.ck, room.id, now) : undefined;
      if (!room || !claims) {
        this.o.log('refused', { reason: 'bad_client_credential' });
        return reject(socket, 401, 'Unauthorized');
      }
      if (room.clients.size >= this.o.maxClientsPerRoom) {
        this.o.log('refused', { reason: 'room_full', room: roomTag(room.id) });
        return reject(socket, 429, 'Too Many Requests');
      }
      this.wss.handleUpgrade(request, socket, Buffer.alloc(0), (ws) => this.acceptClient(ws, room, claims.sub, claims.exp, ip));
      return;
    }

    return reject(socket, 401, 'Unauthorized');
  }

  private countIp(ip: string, delta: number): void {
    const next = (this.perIp.get(ip) ?? 0) + delta;
    if (next <= 0) this.perIp.delete(ip);
    else this.perIp.set(ip, next);
  }

  private expiryTimer(exp: number, onExpire: () => void): NodeJS.Timeout {
    const ms = Math.min(2 ** 31 - 1, Math.max(0, exp * 1000 - this.o.now()));
    const timer = setTimeout(onExpire, ms);
    timer.unref?.();
    return timer;
  }

  private acceptServer(ws: WebSocket, claims: ServerClaims, ip: string): void {
    this.countIp(ip, 1);
    const previous = this.rooms.get(claims.room);
    if (previous) {
      // The same licence and server id reconnecting (a half-open old socket):
      // the new one wins, and the old one's phones must reconnect to it.
      this.rooms.delete(claims.room);
      this.dropRoom(previous, 4009, 'Replaced');
    }
    const room: Room = { id: claims.room, server: ws, serverIp: ip, claims, serverAlive: true, clients: new Map() };
    this.rooms.set(room.id, room);
    room.expiry = this.expiryTimer(claims.exp, () => this.serverExpired(room));
    this.o.log('server_connected', { room: roomTag(room.id) });

    ws.on('pong', () => {
      room.serverAlive = true;
    });
    ws.on('message', (data, isBinary) => this.fromServer(room, data, isBinary));
    ws.on('close', () => {
      this.countIp(ip, -1);
      clearTimeout(room.expiry);
      if (this.rooms.get(room.id) === room) {
        this.rooms.delete(room.id);
        this.dropRoom(room, 1012, 'Server gone');
      }
      this.o.log('server_disconnected', { room: roomTag(room.id) });
    });
    ws.on('error', () => undefined);
    ws.send(JSON.stringify({ t: 'ready', room: room.id }));
  }

  private serverExpired(room: Room): void {
    this.o.log('server_credential_expired', { room: roomTag(room.id) });
    room.server.close(4001, 'Credential expired');
  }

  private acceptClient(ws: WebSocket, room: Room, sub: string, exp: number, ip: string): void {
    // The room may have changed hands while the upgrade completed.
    if (this.rooms.get(room.id) !== room || room.clients.size >= this.o.maxClientsPerRoom) {
      ws.close(1013, 'Try again');
      return;
    }
    this.countIp(ip, 1);
    const client: ClientConn = { id: randomBytes(12).toString('base64url'), socket: ws, ip, sub, lastFrameAt: this.o.now(), alive: true };
    client.expiry = this.expiryTimer(exp, () => ws.close(4001, 'Credential expired'));
    room.clients.set(client.id, client);
    this.sendToServer(room, { t: 'open', c: client.id, sub });

    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('message', (data, isBinary) => {
      this.o.inspect?.('client', Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
      if (isBinary) {
        ws.close(1003, 'Text frames only');
        return;
      }
      const text = String(data);
      if (Buffer.byteLength(text, 'utf8') > this.o.maxFrameBytes - WRAP_OVERHEAD_BYTES) {
        this.o.log('refused', { reason: 'frame_too_large', room: roomTag(room.id) });
        ws.close(1009, FRAME_TOO_LARGE_REASON);
        return;
      }
      client.lastFrameAt = this.o.now();
      this.sendToServer(room, { t: 'msg', c: client.id, d: text });
    });
    ws.on('close', () => {
      this.countIp(ip, -1);
      clearTimeout(client.expiry);
      if (room.clients.get(client.id) === client) {
        room.clients.delete(client.id);
        this.sendToServer(room, { t: 'close', c: client.id });
      }
    });
    ws.on('error', () => undefined);
  }

  private sendToServer(room: Room, frame: object): void {
    if (room.server.readyState !== 1) return;
    try {
      room.server.send(JSON.stringify(frame));
    } catch {
      // The close handler cleans up.
    }
  }

  private fromServer(room: Room, data: RawData, isBinary: boolean): void {
    this.o.inspect?.('server', Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
    if (isBinary) {
      room.server.close(1003, 'Text frames only');
      return;
    }
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(String(data)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (frame === null || typeof frame !== 'object') return;
    const t = frame['t'];
    if (t === 'refresh') {
      const claims = verifyServerCredential(frame['credential'], this.o.signingKey, this.o.now());
      if (!claims || claims.room !== room.id) {
        this.o.log('refused', { reason: 'bad_refresh', room: roomTag(room.id) });
        room.server.close(4001, 'Unauthorized');
        return;
      }
      room.claims = claims;
      clearTimeout(room.expiry);
      room.expiry = this.expiryTimer(claims.exp, () => this.serverExpired(room));
      this.sendToServer(room, { t: 'refreshed', exp: claims.exp });
      return;
    }
    const client = typeof frame['c'] === 'string' ? room.clients.get(frame['c']) : undefined;
    if (!client) return;
    if (t === 'msg' && typeof frame['d'] === 'string') {
      if (client.socket.readyState === 1) client.socket.send(frame['d']);
      return;
    }
    if (t === 'close') {
      const code = typeof frame['code'] === 'number' && Number.isInteger(frame['code']) &&
        frame['code'] >= 4000 && frame['code'] <= 4999 ? frame['code'] : 1000;
      room.clients.delete(client.id);
      clearTimeout(client.expiry);
      client.socket.close(code, code === 4001 ? 'Unauthorized' : '');
    }
  }

  private dropRoom(room: Room, code: number, reason: string): void {
    clearTimeout(room.expiry);
    for (const client of room.clients.values()) {
      clearTimeout(client.expiry);
      client.socket.close(1012, 'Server gone');
    }
    room.clients.clear();
    if (room.server.readyState === 1) room.server.close(code, reason);
  }

  /** Ping everyone, drop whoever missed the last ping, close idle phones. */
  private sweep(): void {
    const now = this.o.now();
    for (const room of this.rooms.values()) {
      if (!room.serverAlive) {
        room.server.terminate();
        continue;
      }
      room.serverAlive = false;
      room.server.ping();
      for (const client of room.clients.values()) {
        if (!client.alive) {
          client.socket.terminate();
          continue;
        }
        if (now - client.lastFrameAt > this.o.idleMs) {
          client.socket.close(4000, 'Idle');
          continue;
        }
        client.alive = false;
        client.socket.ping();
      }
    }
  }
}
