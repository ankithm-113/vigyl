/**
 * IP address parsing for the login watcher and auto-ban (part 2, features 97
 * and 98).
 *
 * A ban puts an address into a firewall command, so the address must be an
 * address and nothing else: no hostname (DNS is not ours to trust), no CIDR
 * (a ban is one host), no zone id, no brackets, no leading zeros that some
 * parsers read as octal. Both parsers are hand-written and return the
 * canonical text, which is all that ever reaches a command.
 */

export type IpFamily = 4 | 6;

export interface ParsedIp {
  family: IpFamily;
  /** Canonical text: dotted decimal, or RFC 5952 lower-case compressed IPv6. */
  text: string;
  /** 4 or 16 bytes. */
  bytes: number[];
}

const DIGITS = new RegExp('^[0-9]{1,3}$');
const HEX = new RegExp('^[0-9A-Fa-f]{1,4}$');

export function parseIpv4(text: string): ParsedIp | undefined {
  if (typeof text !== 'string' || text.length > 15) return undefined;
  const parts = text.split('.');
  if (parts.length !== 4) return undefined;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!DIGITS.test(part)) return undefined;
    // "010" is octal to inet_aton and decimal to others: refuse the ambiguity.
    if (part.length > 1 && part.startsWith('0')) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    bytes.push(value);
  }
  return { family: 4, text: bytes.join('.'), bytes };
}

function ipv6Text(bytes: readonly number[]): string {
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i]! << 8) | bytes[i + 1]!);
  // The longest run of two or more zero groups becomes "::" (the first, on a tie).
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j += 1;
    if (j - i > bestLength && j - i >= 2) {
      bestStart = i;
      bestLength = j - i;
    }
    i = j;
  }
  const hex = groups.map((group) => group.toString(16));
  if (bestStart === -1) return hex.join(':');
  return hex.slice(0, bestStart).join(':') + '::' + hex.slice(bestStart + bestLength).join(':');
}

export function parseIpv6(text: string): ParsedIp | undefined {
  if (typeof text !== 'string' || text.length < 2 || text.length > 45) return undefined;
  if (text.includes('%') || text.includes('/') || text.includes('[')) return undefined;
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const parseGroups = (part: string, allowV4Tail: boolean): number[] | undefined => {
    if (part === '') return [];
    const pieces = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i]!;
      if (allowV4Tail && i === pieces.length - 1 && piece.includes('.')) {
        const v4 = parseIpv4(piece);
        if (v4 === undefined) return undefined;
        out.push((v4.bytes[0]! << 8) | v4.bytes[1]!, (v4.bytes[2]! << 8) | v4.bytes[3]!);
        continue;
      }
      if (!HEX.test(piece)) return undefined;
      out.push(parseInt(piece, 16));
    }
    return out;
  };
  let groups: number[];
  if (halves.length === 1) {
    const all = parseGroups(halves[0]!, true);
    if (all === undefined || all.length !== 8) return undefined;
    groups = all;
  } else {
    const head = parseGroups(halves[0]!, false);
    const tail = parseGroups(halves[1]!, true);
    if (head === undefined || tail === undefined) return undefined;
    const missing = 8 - head.length - tail.length;
    // "::" stands for at least one zero group.
    if (missing < 1) return undefined;
    groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
  }
  const bytes: number[] = [];
  for (const group of groups) bytes.push(group >> 8, group & 0xff);
  return { family: 6, text: ipv6Text(bytes), bytes };
}

/** An IPv4 or IPv6 address, or undefined. Hostnames, CIDRs, ports and zone ids are refused. */
export function parseIp(text: string): ParsedIp | undefined {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (trimmed !== text || trimmed === '') return undefined;
  return trimmed.includes(':') ? parseIpv6(trimmed) : parseIpv4(trimmed);
}

export interface Cidr {
  family: IpFamily;
  bytes: number[];
  prefix: number;
  text: string;
}

/** "203.0.113.0/24", "2001:db8::/32", or a bare address (a /32 or /128). For allow-lists only, never for a ban. */
export function parseCidr(text: string): Cidr | undefined {
  if (typeof text !== 'string') return undefined;
  const slash = text.indexOf('/');
  const address = parseIp(slash === -1 ? text : text.slice(0, slash));
  if (address === undefined) return undefined;
  const max = address.family === 4 ? 32 : 128;
  let prefix = max;
  if (slash !== -1) {
    const prefixText = text.slice(slash + 1);
    if (!new RegExp('^[0-9]{1,3}$').test(prefixText)) return undefined;
    prefix = Number(prefixText);
    if (prefix > max) return undefined;
  }
  return { family: address.family, bytes: address.bytes, prefix, text: address.text + '/' + prefix };
}

export function cidrContains(cidr: Cidr, ip: ParsedIp): boolean {
  const candidate = mappedV4(ip) ?? ip;
  if (cidr.family !== candidate.family) return false;
  let bits = cidr.prefix;
  for (let i = 0; i < cidr.bytes.length && bits > 0; i += 1) {
    const take = Math.min(8, bits);
    const mask = (0xff << (8 - take)) & 0xff;
    if ((cidr.bytes[i]! & mask) !== (candidate.bytes[i]! & mask)) return false;
    bits -= take;
  }
  return true;
}

/** ::ffff:192.0.2.1 as the IPv4 address it carries, else undefined. */
export function mappedV4(ip: ParsedIp): ParsedIp | undefined {
  if (ip.family !== 6) return undefined;
  for (let i = 0; i < 10; i += 1) if (ip.bytes[i] !== 0) return undefined;
  if (ip.bytes[10] !== 0xff || ip.bytes[11] !== 0xff) return undefined;
  const bytes = ip.bytes.slice(12);
  return { family: 4, text: bytes.join('.'), bytes };
}

const PRIVATE_RANGES: readonly Cidr[] = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '100.64.0.0/10',
  '0.0.0.0/8',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
].map((text) => parseCidr(text) as Cidr);

/** Loopback, link-local, RFC 1918, CGNAT and IPv6 unique-local. */
export function isPrivateIp(ip: ParsedIp): boolean {
  return PRIVATE_RANGES.some((range) => cidrContains(range, ip));
}

/** Addresses no firewall rule should ever name: unspecified, broadcast, multicast. */
export function isSpecialIp(ip: ParsedIp): boolean {
  const v4 = mappedV4(ip) ?? ip;
  if (v4.family === 4) return v4.text === '0.0.0.0' || v4.text === '255.255.255.255' || (v4.bytes[0]! >= 224 && v4.bytes[0]! <= 239);
  return v4.bytes.every((byte) => byte === 0) || v4.bytes[0] === 0xff;
}

/** The /24 (IPv4) or /64 (IPv6) an address is in, as text: the login watcher's "same network" key. */
export function networkKey(ip: ParsedIp): string {
  const v4 = mappedV4(ip) ?? ip;
  if (v4.family === 4) return v4.bytes.slice(0, 3).join('.') + '.0/24';
  const bytes = [...v4.bytes.slice(0, 8), ...new Array<number>(8).fill(0)];
  return ipv6Text(bytes) + '/64';
}
