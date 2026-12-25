/**
 * A short-lived self-signed certificate for the Month 15 TLS tests, built at
 * runtime with node:crypto and a minimal DER writer: no dependency and no
 * openssl binary. No tests here; it is a .test file so it never ships.
 */
import * as crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import * as tls from 'node:tls';

const NL = String.fromCharCode(10);

function derLength(n: number): Buffer {
  if (n < 128) return Buffer.from([n]);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const seq = (...parts: Buffer[]): Buffer => tlv(0x30, ...parts);

function oid(text: string): Buffer {
  const arcs = text.split('.').map(Number);
  const bytes = [40 * arcs[0]! + arcs[1]!];
  for (const arc of arcs.slice(2)) {
    const chunk: number[] = [arc & 0x7f];
    let rest = Math.floor(arc / 128);
    while (rest > 0) {
      chunk.unshift(0x80 | (rest & 0x7f));
      rest = Math.floor(rest / 128);
    }
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function utcTime(at: Date): Buffer {
  const two = (n: number): string => String(n).padStart(2, '0');
  const text = two(at.getUTCFullYear() % 100) + two(at.getUTCMonth() + 1) + two(at.getUTCDate()) +
    two(at.getUTCHours()) + two(at.getUTCMinutes()) + two(at.getUTCSeconds()) + 'Z';
  return tlv(0x17, Buffer.from(text, 'ascii'));
}

function name(cn: string): Buffer {
  return seq(tlv(0x31, seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn, 'utf8')))));
}

export interface SelfSigned {
  key: string;
  cert: string;
}

export function selfSigned(opts: { cn: string; dns?: string[]; ips?: number[][]; notBefore: Date; notAfter: Date }): SelfSigned {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sigAlg = seq(oid('1.2.840.10045.4.3.2'));
  const names = [
    ...(opts.dns ?? []).map((d) => tlv(0x82, Buffer.from(d, 'ascii'))),
    ...(opts.ips ?? []).map((ip) => tlv(0x87, Buffer.from(ip))),
  ];
  const san = seq(oid('2.5.29.17'), tlv(0x04, seq(...names)));
  const serial = crypto.randomBytes(8);
  // DER wants the shortest INTEGER: clearing only the top bit left a 0x00 first
  // byte on about 1 cert in 256, a padded integer OpenSSL rejects ("illegal
  // padding"), which made the cert-watch and security-checks TLS tests flaky.
  // 0x40-0x7f keeps it positive and minimal.
  serial[0] = (serial[0]! & 0x3f) | 0x40;
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, serial),
    sigAlg,
    name('Vigyl Test CA'),
    seq(utcTime(opts.notBefore), utcTime(opts.notAfter)),
    name(opts.cn),
    spki,
    tlv(0xa3, seq(san)),
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const der = seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const b64 = der.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  const cert = ['-----BEGIN CERTIFICATE-----', ...lines, '-----END CERTIFICATE-----', ''].join(NL);
  return { key: String(privateKey.export({ type: 'pkcs8', format: 'pem' })), cert };
}

export const LOCALHOST_IP = [127, 0, 0, 1];

/** A TLS server on 127.0.0.1 that closes each connection after the handshake. */
export async function tlsServer(pair: SelfSigned): Promise<{ port: number; close: () => Promise<void> }> {
  const server = tls.createServer({ key: pair.key, cert: pair.cert }, (socket) => socket.end());
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
