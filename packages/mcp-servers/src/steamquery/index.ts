#!/usr/bin/env node
/**
 * Steam A2S query MCP server (part 2 feature 117): player counts and the map
 * of Valheim, Rust, ARK, CS and other Source-query game servers, over UDP.
 *
 * Read only. The servers it may ask are the operator's list in A2S_SERVERS
 * (name=host:port, comma separated); a tool names one of them, never an
 * address, so the model cannot point a query anywhere else. A2S carries no
 * secret. Split (multi-packet) answers are refused, not reassembled.
 */
import { SERVER_VERSION } from '../shared/version';
import * as dgram from 'node:dgram';
import { isIP } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { VendorError, runMain, toolRegistrar } from '../shared/cloud-http';
import type { Risk } from '../shared/risk';
import { dataResult } from '../shared/untrusted';

const SERVER_NAME = 'vigyl-steamquery';
const VERSION = SERVER_VERSION;

export const TOOL_RISKS: Readonly<Record<string, Risk>> = Object.freeze({
  a2s_servers: 'read',
  a2s_info: 'read',
  a2s_players: 'read',
});

export const A2S_TIMEOUT_MS = 5_000;
export const MAX_SERVERS = 50;
const MAX_PLAYERS_SHOWN = 100;

const HEADER = [0xff, 0xff, 0xff, 0xff];
const INFO_REQUEST = 0x54;
const PLAYER_REQUEST = 0x55;
const CHALLENGE = 0x41;
const INFO_REPLY = 0x49;
const PLAYER_REPLY = 0x44;

export interface GameServer {
  name: string;
  host: string;
  port: number;
}

const NAME = new RegExp('^[a-z0-9][a-z0-9_-]{0,31}$');
const HOSTNAME = new RegExp('^[A-Za-z0-9]([A-Za-z0-9-]{0,62})?([.][A-Za-z0-9]([A-Za-z0-9-]{0,62})?)*$');

/** Parse A2S_SERVERS; errors name the variable, never the value. */
export function parseServers(raw: string | undefined): { servers: GameServer[]; error: string } {
  const text = (raw ?? '').trim();
  if (!text) return { servers: [], error: 'A2S_SERVERS is not set (name=host:port, comma separated).' };
  const servers: GameServer[] = [];
  for (const part of text.split(',')) {
    const entry = part.trim();
    const eq = entry.indexOf('=');
    const colon = entry.lastIndexOf(':');
    if (eq < 1 || colon < eq + 2) return { servers: [], error: 'A2S_SERVERS has an entry that is not name=host:port.' };
    const name = entry.slice(0, eq).trim().toLowerCase();
    let host = entry.slice(eq + 1, colon).trim();
    const portText = entry.slice(colon + 1).trim();
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    const port = /^[0-9]{1,5}$/.test(portText) ? Number(portText) : 0;
    if (!NAME.test(name)) return { servers: [], error: 'A2S_SERVERS has a name that is not 1-32 of a-z, 0-9, _ and -.' };
    if (!(isIP(host) || (HOSTNAME.test(host) && host.length <= 253))) return { servers: [], error: 'A2S_SERVERS has a host that is not an IP address or host name.' };
    if (port < 1 || port > 65535) return { servers: [], error: 'A2S_SERVERS has a port outside 1-65535.' };
    if (servers.some((s) => s.name === name)) return { servers: [], error: 'A2S_SERVERS names ' + name + ' twice.' };
    servers.push({ name, host, port });
  }
  if (servers.length > MAX_SERVERS) return { servers: [], error: 'A2S_SERVERS lists more than ' + MAX_SERVERS + ' servers.' };
  return { servers, error: '' };
}

/** A bounds-checked reader over one reply. */
class Reader {
  private offset: number;
  constructor(private readonly buf: Buffer, start: number) {
    this.offset = start;
  }
  private need(n: number): void {
    if (this.offset + n > this.buf.length) throw new VendorError('The game server sent a short or malformed answer.');
  }
  byte(): number {
    this.need(1);
    return this.buf.readUInt8(this.offset++);
  }
  short(): number {
    this.need(2);
    const v = this.buf.readUInt16LE(this.offset);
    this.offset += 2;
    return v;
  }
  long(): number {
    this.need(4);
    const v = this.buf.readInt32LE(this.offset);
    this.offset += 4;
    return v;
  }
  float(): number {
    this.need(4);
    const v = this.buf.readFloatLE(this.offset);
    this.offset += 4;
    return v;
  }
  cstring(max = 256): string {
    const end = this.buf.indexOf(0, this.offset);
    if (end < 0) throw new VendorError('The game server sent a short or malformed answer.');
    const value = this.buf.subarray(this.offset, end).toString('utf8');
    this.offset = end + 1;
    return clean(value).slice(0, max);
  }
  get done(): boolean {
    return this.offset >= this.buf.length;
  }
}

function clean(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code >= 32 && code !== 127 && !(code >= 0xd800 && code <= 0xdfff)) out += char;
  }
  return out;
}

export function infoRequest(challenge?: Buffer): Buffer {
  return Buffer.concat([Buffer.from([...HEADER, INFO_REQUEST]), Buffer.from('Source Engine Query', 'latin1'), Buffer.from([0]), challenge ?? Buffer.alloc(0)]);
}

export function playerRequest(challenge?: Buffer): Buffer {
  return Buffer.concat([Buffer.from([...HEADER, PLAYER_REQUEST]), challenge ?? Buffer.from(HEADER)]);
}

export type Exchange = (server: GameServer, request: Buffer) => Promise<Buffer>;

/** Send one datagram and wait for one answer. */
export function udpExchange(timeoutMs = A2S_TIMEOUT_MS): Exchange {
  return (server, request) => new Promise((resolve, reject) => {
    const socket = dgram.createSocket(isIP(server.host) === 6 ? 'udp6' : 'udp4');
    let settled = false;
    const finish = (error: Error | undefined, reply?: Buffer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      if (error) reject(error);
      else resolve(reply!);
    };
    const timer = setTimeout(() => finish(new VendorError(server.name + ' did not answer the query within ' + Math.round(timeoutMs / 1000) + ' seconds (is the query port right, and open in the firewall?).')), timeoutMs);
    socket.on('message', (msg: Buffer) => finish(undefined, msg));
    socket.on('error', () => finish(new VendorError('Could not query ' + server.name + '.')));
    socket.send(request, server.port, server.host, (error) => {
      if (error) finish(new VendorError('Could not query ' + server.name + ' (the host name may not resolve).'));
    });
  });
}

/** Send a request, answer one challenge if asked, and return the reply after its type byte. */
async function query(exchange: Exchange, server: GameServer, build: (challenge?: Buffer) => Buffer, want: number): Promise<Buffer> {
  let reply = await exchange(server, build());
  for (let tries = 0; tries < 2; tries++) {
    if (reply.length < 5) throw new VendorError('The game server sent a short or malformed answer.');
    const head = reply.readInt32LE(0);
    if (head === -2) throw new VendorError(server.name + ' sent a split (multi-packet) answer, which this server does not reassemble.');
    if (head !== -1) throw new VendorError('The game server sent something that is not an A2S answer.');
    const type = reply.readUInt8(4);
    if (type === want) return reply;
    if (type !== CHALLENGE || reply.length < 9) break;
    reply = await exchange(server, build(reply.subarray(5, 9)));
  }
  throw new VendorError(server.name + ' did not give a usable answer to the query.');
}

export function parseInfo(reply: Buffer): Record<string, unknown> {
  const r = new Reader(reply, 5);
  const protocol = r.byte();
  const name = r.cstring();
  const map = r.cstring(100);
  const folder = r.cstring(100);
  const game = r.cstring(100);
  const appId = r.short();
  const players = r.byte();
  const maxPlayers = r.byte();
  const bots = r.byte();
  const type = String.fromCharCode(r.byte());
  const environment = String.fromCharCode(r.byte());
  const password = r.byte() === 1;
  const vac = r.byte() === 1;
  const version = r.done ? undefined : r.cstring(50);
  return {
    name, map, game, folder, app_id: appId, protocol,
    players, max_players: maxPlayers, bots,
    server_type: type === 'd' ? 'dedicated' : type === 'l' ? 'listen' : type === 'p' ? 'proxy' : 'unknown',
    os: environment === 'l' ? 'linux' : environment === 'w' ? 'windows' : environment === 'm' || environment === 'o' ? 'mac' : 'unknown',
    password_protected: password,
    vac,
    version,
  };
}

export function parsePlayers(reply: Buffer): { count: number; players: Array<{ name: string; score: number; minutes: number }> } {
  const r = new Reader(reply, 5);
  const count = r.byte();
  const players: Array<{ name: string; score: number; minutes: number }> = [];
  for (let i = 0; i < count && !r.done; i++) {
    r.byte();
    const name = r.cstring(64);
    const score = r.long();
    const seconds = r.float();
    if (players.length < MAX_PLAYERS_SHOWN) players.push({ name, score, minutes: Number.isFinite(seconds) ? Math.round(seconds / 60) : 0 });
  }
  return { count, players };
}

export interface SteamQueryDeps {
  env: Record<string, string | undefined>;
  exchange: Exchange;
}

export function createSteamQueryDeps(env: Record<string, string | undefined> = process.env): SteamQueryDeps {
  return { env, exchange: udpExchange() };
}

export function registerSteamQueryTools(server: McpServer, deps: SteamQueryDeps): void {
  const tool = toolRegistrar(server, 'Steam query', TOOL_RISKS);
  const pick = (name: string): GameServer => {
    const { servers, error } = parseServers(deps.env.A2S_SERVERS);
    if (error) throw new VendorError(error);
    const found = servers.find((s) => s.name === name.toLowerCase());
    if (!found) throw new VendorError('No game server named ' + name + ' in A2S_SERVERS. Known: ' + servers.map((s) => s.name).join(', ') + '.');
    return found;
  };
  const named = z.object({ server: z.string().regex(new RegExp('^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$')) });

  tool('a2s_servers', {
    title: 'Game servers Vigyl can query',
    description: 'The game servers listed in A2S_SERVERS (names, hosts and query ports).',
    schema: z.object({}),
    invalid: 'This tool takes no arguments.',
  }, async () => {
    const { servers, error } = parseServers(deps.env.A2S_SERVERS);
    if (error) throw new VendorError(error);
    return dataResult('game servers', servers);
  });

  tool('a2s_info', {
    title: 'Game server status',
    description: 'Ask one listed game server (A2S_INFO): name, map, player count, max players, bots, version.',
    schema: named,
    invalid: 'Invalid server: the name of an entry in A2S_SERVERS.',
  }, async ({ server: name }) => {
    const target = pick(name);
    const reply = await query(deps.exchange, target, infoRequest, INFO_REPLY);
    return dataResult('game server info', { server: target.name, ...parseInfo(reply) });
  });

  tool('a2s_players', {
    title: 'Players on a game server',
    description: 'Ask one listed game server who is playing (A2S_PLAYER): count, names, score and minutes played. Some games (Valheim) leave names empty.',
    schema: named,
    invalid: 'Invalid server: the name of an entry in A2S_SERVERS.',
  }, async ({ server: name }) => {
    const target = pick(name);
    const reply = await query(deps.exchange, target, playerRequest, PLAYER_REPLY);
    return dataResult('game server players', { server: target.name, ...parsePlayers(reply) });
  });
}

if (require.main === module) {
  runMain(SERVER_NAME, VERSION, (server) => registerSteamQueryTools(server, createSteamQueryDeps()));
}
