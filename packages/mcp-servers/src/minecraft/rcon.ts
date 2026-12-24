/**
 * A small Minecraft RCON client over node:net (part 2 feature 117).
 *
 * RCON packets: int32 LE length of the rest, int32 LE request id, int32 LE
 * type, the body, then two zero bytes. Auth is type 3; the server answers
 * type 2 with our id, or id -1 for a wrong password. A command is type 2; its
 * answer is type 0 with our id.
 *
 * RCON has no encryption: the password and every command cross the network
 * in clear. So the host must be a private or loopback IP literal (never a
 * name); a remote server is reached through an SSH tunnel to 127.0.0.1.
 */
import * as net from 'node:net';

import { isPrivateAddress } from '../shared/self-hosted';

export const RCON_TIMEOUT_MS = 10_000;
/** Minecraft refuses commands longer than this many bytes. */
export const MAX_COMMAND_BYTES = 1446;
/** Answers are at most 4096 bytes a packet; anything far past that is not RCON. */
export const MAX_REPLY_BYTES = 64 * 1024;

const TYPE_AUTH = 3;
const TYPE_EXEC = 2;
const TYPE_AUTH_RESPONSE = 2;
const TYPE_RESPONSE = 0;
const AUTH_ID = 1;
const COMMAND_ID = 2;

export class RconError extends Error {}

export interface RconTarget {
  host: string;
  port: number;
  password: string;
  timeoutMs?: number;
}

export interface RconPacket {
  id: number;
  type: number;
  body: string;
}

export function encodePacket(id: number, type: number, body: string): Buffer {
  const payload = Buffer.from(body, 'utf8');
  const out = Buffer.alloc(14 + payload.length);
  out.writeInt32LE(10 + payload.length, 0);
  out.writeInt32LE(id, 4);
  out.writeInt32LE(type, 8);
  payload.copy(out, 12);
  return out;
}

/** Whole packets from the front of a buffer, and what is left over. */
export function decodePackets(buffer: Buffer): { packets: RconPacket[]; rest: Buffer } {
  const packets: RconPacket[] = [];
  let offset = 0;
  while (buffer.length - offset >= 4) {
    const length = buffer.readInt32LE(offset);
    if (length < 10 || length > 4096 + 10) throw new RconError('The server sent something that is not an RCON packet.');
    if (buffer.length - offset - 4 < length) break;
    const id = buffer.readInt32LE(offset + 4);
    const type = buffer.readInt32LE(offset + 8);
    const body = buffer.subarray(offset + 12, offset + 4 + length - 2).toString('utf8');
    packets.push({ id, type, body });
    offset += 4 + length;
  }
  return { packets, rest: buffer.subarray(offset) };
}

/** The RCON settings from the environment; errors name variables, never values. */
export function rconTarget(env: Record<string, string | undefined>): { target?: RconTarget; error: string } {
  const host = env.MC_RCON_HOST?.trim() ?? '';
  const portText = env.MC_RCON_PORT?.trim() || '25575';
  const password = env.MC_RCON_PASSWORD ?? '';
  if (!host) return { error: 'MC_RCON_HOST is not set.' };
  if (!isPrivateAddress(host)) {
    return { error: 'MC_RCON_HOST must be a private or loopback IP address: RCON sends its password unencrypted. Reach a remote server through an SSH tunnel to 127.0.0.1.' };
  }
  let port = 0;
  for (const char of portText) if (char < '0' || char > '9') port = -1;
  if (port === 0) port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'MC_RCON_PORT is not a port number.' };
  if (!password) return { error: 'MC_RCON_PASSWORD is not set.' };
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return { target: { host: bare, port, password }, error: '' };
}

export interface RconOptions {
  /** For `stop`: the server may close the connection instead of answering. */
  closeIsSuccess?: boolean;
}

/** Log in and run one command; resolves with the server's answer. */
export function rconCommand(target: RconTarget, command: string, options: RconOptions = {}): Promise<string> {
  if (Buffer.byteLength(command, 'utf8') > MAX_COMMAND_BYTES) return Promise.reject(new RconError('The command is too long for RCON.'));
  const timeoutMs = target.timeoutMs ?? RCON_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    let sent = false;
    let pending: Buffer = Buffer.alloc(0);
    const socket = net.createConnection({ host: target.host, port: target.port });
    const finish = (error: Error | undefined, value?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value ?? '');
    };
    const timer = setTimeout(() => finish(new RconError('The Minecraft server did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.')), timeoutMs);
    socket.on('connect', () => socket.write(encodePacket(AUTH_ID, TYPE_AUTH, target.password)));
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      if (pending.length > MAX_REPLY_BYTES) {
        finish(new RconError('The Minecraft server answer was too large.'));
        return;
      }
      let decoded: { packets: RconPacket[]; rest: Buffer };
      try {
        decoded = decodePackets(pending);
      } catch (error) {
        finish(error as Error);
        return;
      }
      pending = decoded.rest;
      for (const packet of decoded.packets) {
        if (packet.id === -1) {
          finish(new RconError('The Minecraft server refused the RCON password (check MC_RCON_PASSWORD).'));
          return;
        }
        if (!sent && packet.id === AUTH_ID && packet.type === TYPE_AUTH_RESPONSE) {
          sent = true;
          socket.write(encodePacket(COMMAND_ID, TYPE_EXEC, command));
        } else if (sent && packet.id === COMMAND_ID && packet.type === TYPE_RESPONSE) {
          finish(undefined, packet.body);
          return;
        }
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (sent && options.closeIsSuccess) finish(undefined, '');
      else finish(new RconError(error.code === 'ECONNREFUSED' ? 'Nothing is listening on the RCON port (is enable-rcon=true in server.properties?).' : 'Could not reach the Minecraft server over RCON.'));
    });
    socket.on('close', () => {
      if (sent && options.closeIsSuccess) finish(undefined, '');
      else finish(new RconError('The Minecraft server closed the RCON connection.'));
    });
  });
}

/** Drop Minecraft colour codes (the section sign and the character after it) and control characters. */
export function plainText(text: string, max = 4000): string {
  let out = '';
  let skip = false;
  for (const char of text) {
    if (skip) {
      skip = false;
      continue;
    }
    const code = char.codePointAt(0)!;
    if (code === 167) {
      skip = true;
      continue;
    }
    if (code === 10) out += char;
    else if (code >= 32 && code !== 127) out += char;
  }
  return out.slice(0, max);
}
