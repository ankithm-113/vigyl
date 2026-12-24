/**
 * SSL certificate and domain expiry watch (Month 15, feature 45).
 *
 * Once a day, for each `cert_watch.hosts` entry (host or host:port, 443 by
 * default), connect with node:tls and read the certificate: when it expires,
 * who issued it, whether it is valid for the host name, and whether the
 * chain is trusted. The domain's own expiry comes from RDAP
 * (https://rdap.org/domain/<name>, plain fetch); an RDAP error only means
 * that column is empty.
 *
 * Alerts go out at 30, 14, 7 and 1 days left, once per threshold per host
 * per certificate: the state is kept in .vigyl/cert-watch.json (0600), so a
 * restart does not repeat them, and a renewed certificate (a new expiry
 * date) starts over. Nothing is ever renewed here: the daemon may propose
 * `certbot renew` as a command that waits for approval.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as tls from 'node:tls';
import { z } from 'zod';

import { logger } from './logger';

export const DEFAULT_THRESHOLDS = [30, 14, 7, 1] as const;
export const DAY_MS = 86_400_000;
export const RDAP_BASE = 'https://rdap.org/domain/';
export const RENEW_COMMAND = 'certbot renew';
const CONNECT_TIMEOUT_MS = 10_000;
const RDAP_TIMEOUT_MS = 10_000;

const HOST_LABEL = 'abcdefghijklmnopqrstuvwxyz0123456789-';

/** A DNS name or IPv4 address: lowercase letters, digits, '-' and '.'. */
export function isHostName(value: string): boolean {
  if (value.length === 0 || value.length > 253) return false;
  const labels = value.split('.');
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return false;
    if (label.startsWith('-') || label.endsWith('-')) return false;
    for (const char of label) if (!HOST_LABEL.includes(char)) return false;
  }
  return true;
}

export interface HostTarget {
  host: string;
  port: number;
}

/** "example.com", "example.com:8443". IPv6 is not accepted. */
export function parseHostEntry(entry: string): HostTarget | undefined {
  const trimmed = entry.trim().toLowerCase();
  const colon = trimmed.lastIndexOf(':');
  const host = colon === -1 ? trimmed : trimmed.slice(0, colon);
  const portText = colon === -1 ? '443' : trimmed.slice(colon + 1);
  if (!isHostName(host)) return undefined;
  if (portText.length === 0 || portText.length > 5) return undefined;
  for (const char of portText) if (!'0123456789'.includes(char)) return undefined;
  const port = Number(portText);
  if (port < 1 || port > 65535) return undefined;
  return { host, port };
}

export const CertWatchConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    hosts: z
      .array(z.string().refine((entry) => parseHostEntry(entry) !== undefined, 'must be a host name or host:port'))
      .max(100)
      .default([]),
    thresholds_days: z.array(z.number().int().min(1).max(365)).min(1).max(10).default([...DEFAULT_THRESHOLDS]),
    interval_hours: z.number().int().min(1).max(168).default(24),
    /** Look up each host's registered domain through RDAP. */
    check_domains: z.boolean().default(true),
    /** Propose `certbot renew` (a command that waits for approval) with a certificate alert. */
    propose_renew: z.boolean().default(false),
  })
  .strict();

export type CertWatchConfig = z.infer<typeof CertWatchConfigSchema>;

export function isIpv4(host: string): boolean {
  const parts = host.split('.');
  return parts.length === 4 && parts.every((part) => part !== '' && [...part].every((c) => '0123456789'.includes(c)) && Number(part) <= 255);
}

const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'ltd', 'plc']);

/**
 * The registered domain of a host, for RDAP: the last two labels, or three
 * for names like example.co.uk. A guess: an unusual suffix gives an RDAP
 * error, and the domain column is simply left empty.
 */
export function registeredDomain(host: string): string | undefined {
  if (isIpv4(host) || !host.includes('.')) return undefined;
  const labels = host.split('.');
  const tld = labels[labels.length - 1]!;
  const second = labels[labels.length - 2]!;
  const take = labels.length >= 3 && tld.length === 2 && SECOND_LEVEL.has(second) ? 3 : 2;
  return labels.slice(-take).join('.');
}

export interface CertInfo {
  validTo: string;
  validFrom?: string;
  issuer?: string;
  subject?: string;
  /** The certificate covers the host name (SAN, or CN when there is no SAN). */
  nameMatches: boolean;
  /** The chain verified against the system's trust store. */
  trusted: boolean;
  trustError?: string;
}

export type CertFetcher = (target: HostTarget, timeoutMs: number) => Promise<CertInfo>;

function nameOf(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const pick = (key: string): string | undefined => {
    const v = record[key];
    return typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined;
  };
  return pick('O') ?? pick('CN');
}

/** Read the certificate the host presents. Never sends anything but a TLS hello. */
export const fetchCertificate: CertFetcher = (target, timeoutMs) =>
  new Promise<CertInfo>((resolve, reject) => {
    let settled = false;
    const socket = tls.connect({
      host: target.host,
      port: target.port,
      // SNI is for names only; Node warns when it is given an address.
      ...(isIpv4(target.host) ? {} : { servername: target.host }),
      rejectUnauthorized: false,
    });
    const finish = (err: Error | undefined, info?: CertInfo): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(info!);
    };
    // Not unref'd: this promise waits on it.
    const timer = setTimeout(() => finish(new Error('no TLS answer within ' + Math.round(timeoutMs / 1000) + ' s')), timeoutMs);
    socket.once('error', (err) => finish(new Error(err.message)));
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      if (!cert || typeof cert.valid_to !== 'string' || cert.valid_to === '') {
        finish(new Error('the server sent no certificate'));
        return;
      }
      const identity = tls.checkServerIdentity(target.host, cert);
      const authError = socket.authorizationError;
      finish(undefined, {
        validTo: new Date(cert.valid_to).toISOString(),
        ...(cert.valid_from ? { validFrom: new Date(cert.valid_from).toISOString() } : {}),
        ...(nameOf(cert.issuer) === undefined ? {} : { issuer: nameOf(cert.issuer)! }),
        ...(nameOf(cert.subject) === undefined ? {} : { subject: nameOf(cert.subject)! }),
        nameMatches: identity === undefined,
        trusted: socket.authorized,
        ...(authError ? { trustError: String(authError) } : {}),
      });
    });
  });

export type DomainFetcher = (domain: string, timeoutMs: number) => Promise<string | undefined>;

/** The `expiration` event of an RDAP domain answer, as ISO; undefined when absent. */
export function rdapExpiry(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  const events = (body as Record<string, unknown>).events;
  if (!Array.isArray(events)) return undefined;
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue;
    const e = event as Record<string, unknown>;
    if (e.eventAction === 'expiration' && typeof e.eventDate === 'string') {
      const at = Date.parse(e.eventDate);
      if (!Number.isNaN(at)) return new Date(at).toISOString();
    }
  }
  return undefined;
}

/** RDAP through fetch; any failure is undefined (the domain check is skipped). */
export function rdapFetcher(base: string = RDAP_BASE, fetchImpl: typeof fetch = fetch): DomainFetcher {
  return async (domain, timeoutMs) => {
    const controller = new AbortController();
    // Not unref'd: the fetch below waits on it.
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(base + encodeURIComponent(domain), {
        headers: { accept: 'application/rdap+json, application/json' },
        signal: controller.signal,
        redirect: 'follow',
      });
      if (!response.ok) return undefined;
      const text = await response.text();
      if (text.length > 1_000_000) return undefined;
      return rdapExpiry(JSON.parse(text));
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
}

export interface CertRow {
  host: string;
  port: number;
  /** Set when the TLS check failed. */
  error?: string;
  cert?: CertInfo;
  certDaysLeft?: number;
  domain?: string;
  domainExpires?: string;
  domainDaysLeft?: number;
}

export interface ExpiryAlert {
  kind: 'cert' | 'domain' | 'name';
  host: string;
  port: number;
  /** The threshold crossed (days); 0 for a name mismatch. */
  threshold: number;
  daysLeft: number;
  expires: string;
  title: string;
  text: string;
}

export function daysLeft(iso: string, now: number): number {
  return Math.floor((Date.parse(iso) - now) / DAY_MS);
}

/** The smallest threshold `days` has reached, or undefined when it is above them all. */
export function crossedThreshold(days: number, thresholds: readonly number[]): number | undefined {
  const reached = [...thresholds].sort((a, b) => a - b).filter((t) => days <= t);
  return reached[0];
}

interface WatchState {
  version: 1;
  /** "<kind> <host>:<port> <expiry>" -> thresholds already alerted. */
  alerted: Record<string, number[]>;
}

export function certWatchPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vigyl', 'cert-watch.json');
}

function when(days: number): string {
  if (days < 0) return 'expired ' + -days + ' day' + (-days === 1 ? '' : 's') + ' ago';
  if (days === 0) return 'expires today';
  return 'expires in ' + days + ' day' + (days === 1 ? '' : 's');
}

export interface CertWatcherOptions {
  config: CertWatchConfig;
  stateFile?: string;
  fetchCert?: CertFetcher;
  fetchDomain?: DomainFetcher;
  now?: () => number;
  /** Alerts due this check, after throttling. */
  notify?: (alerts: ExpiryAlert[]) => void;
  timeoutMs?: number;
}

export class CertWatcher {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private readonly targets: HostTarget[];

  constructor(private readonly options: CertWatcherOptions) {
    this.targets = options.config.hosts.map((entry) => parseHostEntry(entry)).filter((t): t is HostTarget => t !== undefined);
  }

  get configured(): boolean {
    return this.options.config.enabled && this.targets.length > 0;
  }

  /** Check every host now, without alerting: for `vigyl certs`. */
  async rows(): Promise<CertRow[]> {
    const now = (this.options.now ?? Date.now)();
    const fetchCert = this.options.fetchCert ?? fetchCertificate;
    const fetchDomain = this.options.config.check_domains ? (this.options.fetchDomain ?? rdapFetcher()) : undefined;
    const timeout = this.options.timeoutMs ?? CONNECT_TIMEOUT_MS;
    const domains = new Map<string, Promise<string | undefined>>();
    return Promise.all(
      this.targets.map(async (target): Promise<CertRow> => {
        const row: CertRow = { host: target.host, port: target.port };
        try {
          row.cert = await fetchCert(target, timeout);
          row.certDaysLeft = daysLeft(row.cert.validTo, now);
        } catch (err) {
          row.error = err instanceof Error ? err.message.slice(0, 200) : 'TLS check failed';
        }
        const domain = registeredDomain(target.host);
        if (fetchDomain !== undefined && domain !== undefined) {
          row.domain = domain;
          // One lookup per domain, however many hosts share it.
          if (!domains.has(domain)) domains.set(domain, fetchDomain(domain, this.options.timeoutMs ?? RDAP_TIMEOUT_MS).catch(() => undefined));
          const expires = await domains.get(domain)!;
          if (expires !== undefined) {
            row.domainExpires = expires;
            row.domainDaysLeft = daysLeft(expires, now);
          }
        }
        return row;
      }),
    );
  }

  /** One daily check: rows, then the alerts not sent before. */
  async check(): Promise<{ rows: CertRow[]; alerts: ExpiryAlert[] }> {
    const rows = await this.rows();
    const state = this.load();
    const thresholds = this.options.config.thresholds_days;
    const alerts: ExpiryAlert[] = [];
    const keep = new Set<string>();

    const consider = (kind: ExpiryAlert['kind'], row: CertRow, expires: string, days: number, threshold: number | undefined): void => {
      const key = kind + ' ' + row.host + ':' + row.port + ' ' + expires;
      keep.add(key);
      if (threshold === undefined) return;
      const done = state.alerted[key] ?? [];
      if (done.includes(threshold)) return;
      // Mark every threshold at or above this one, so a host first seen at 5 days is not then told about 7, 14 and 30.
      state.alerted[key] = [...new Set([...done, ...thresholds.filter((t) => t >= threshold), threshold])].sort((a, b) => a - b);
      const where = row.port === 443 ? row.host : row.host + ':' + row.port;
      if (kind === 'name') {
        alerts.push({
          kind, host: row.host, port: row.port, threshold: 0, daysLeft: days, expires,
          title: 'Certificate name mismatch: ' + where,
          text: 'The certificate on ' + where + ' is not valid for that name' + (row.cert?.subject ? ' (it is for ' + row.cert.subject + ')' : '') + '. Browsers will refuse it.',
        });
        return;
      }
      const what = kind === 'cert' ? 'TLS certificate' : 'Domain ' + (row.domain ?? row.host);
      alerts.push({
        kind, host: row.host, port: row.port, threshold, daysLeft: days, expires,
        title: (kind === 'cert' ? 'Certificate ' : 'Domain ') + when(days) + ': ' + (kind === 'cert' ? where : row.domain ?? row.host),
        text: what + (kind === 'cert' ? ' for ' + where : '') + ' ' + when(days) + ' (' + expires.slice(0, 10) + ')' +
          (kind === 'cert' && row.cert?.issuer ? ', issued by ' + row.cert.issuer : '') + '.' +
          (kind === 'domain' ? ' Renew it with your registrar.' : ''),
      });
    };

    for (const row of rows) {
      if (row.cert !== undefined && row.certDaysLeft !== undefined) {
        consider('cert', row, row.cert.validTo, row.certDaysLeft, crossedThreshold(row.certDaysLeft, thresholds));
        if (!row.cert.nameMatches) consider('name', row, row.cert.validTo, row.certDaysLeft, 0);
      }
      if (row.domainExpires !== undefined && row.domainDaysLeft !== undefined) {
        consider('domain', row, row.domainExpires, row.domainDaysLeft, crossedThreshold(row.domainDaysLeft, thresholds));
      }
    }
    // Forget certificates and domains no longer seen (renewed, or host removed), but keep the ones whose check failed today.
    const failed = new Set(rows.filter((r) => r.error !== undefined).map((r) => r.host + ':' + r.port));
    for (const key of Object.keys(state.alerted)) {
      const hostPort = key.split(' ')[1] ?? '';
      if (!keep.has(key) && !failed.has(hostPort)) delete state.alerted[key];
    }
    this.save(state);
    if (alerts.length > 0) {
      try {
        this.options.notify?.(alerts);
      } catch (err) {
        logger.warn('Certificate alert delivery failed', { reason: err instanceof Error ? err.message : String(err) });
      }
    }
    return { rows, alerts };
  }

  start(): void {
    if (!this.configured || this.timer !== undefined) return;
    const run = async (): Promise<void> => {
      if (this.running) return;
      this.running = true;
      try {
        await this.check();
      } catch (err) {
        logger.warn('Certificate check failed', { reason: err instanceof Error ? err.message : String(err) });
      } finally {
        this.running = false;
      }
    };
    void run();
    this.timer = setInterval(() => void run(), this.options.config.interval_hours * 3_600_000);
    // Nothing waits on the interval itself; it must not keep the process alive.
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private load(): WatchState {
    const file = this.options.stateFile;
    if (file === undefined) return this.memory;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<WatchState>;
      if (parsed.version === 1 && parsed.alerted && typeof parsed.alerted === 'object') {
        const alerted: Record<string, number[]> = {};
        for (const [key, value] of Object.entries(parsed.alerted)) {
          if (Array.isArray(value)) alerted[key] = value.filter((n): n is number => typeof n === 'number');
        }
        return { version: 1, alerted };
      }
    } catch {
      // Missing or unreadable: start over. At worst an alert is sent again.
    }
    return { version: 1, alerted: {} };
  }

  private memory: WatchState = { version: 1, alerted: {} };

  private save(state: WatchState): void {
    const file = this.options.stateFile;
    if (file === undefined) {
      this.memory = state;
      return;
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, file);
    } catch (err) {
      logger.warn('Could not save the certificate watch state', { reason: err instanceof Error ? err.message : String(err) });
    }
  }
}

/** The `vigyl certs` table. */
export function formatCertTable(rows: readonly CertRow[]): string {
  const NL = String.fromCharCode(10);
  const header = ['HOST', 'CERT EXPIRES', 'DAYS', 'ISSUER', 'NAME', 'TRUSTED', 'DOMAIN EXPIRES', 'DAYS'];
  const body = rows.map((row) => {
    const host = row.port === 443 ? row.host : row.host + ':' + row.port;
    if (row.error !== undefined) {
      return [host, 'error: ' + row.error, '', '', '', '', row.domainExpires?.slice(0, 10) ?? '-', row.domainDaysLeft === undefined ? '' : String(row.domainDaysLeft)];
    }
    return [
      host,
      row.cert?.validTo.slice(0, 10) ?? '-',
      row.certDaysLeft === undefined ? '' : String(row.certDaysLeft),
      row.cert?.issuer ?? '-',
      row.cert === undefined ? '-' : row.cert.nameMatches ? 'ok' : 'MISMATCH',
      row.cert === undefined ? '-' : row.cert.trusted ? 'yes' : 'no',
      row.domainExpires?.slice(0, 10) ?? '-',
      row.domainDaysLeft === undefined ? '' : String(row.domainDaysLeft),
    ];
  });
  const all = [header, ...body];
  const widths = header.map((_, i) => Math.max(...all.map((r) => (r[i] ?? '').length)));
  return all.map((r) => r.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd()).join(NL);
}
